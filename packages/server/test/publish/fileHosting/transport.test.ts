import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Server, type Socket } from 'node:net';
import { generateKeyPairSync } from 'node:crypto';
import { posix } from 'node:path';
import ssh2 from 'ssh2';
import { generateSshKey, fingerprintOf } from '../../../src/publish/ssh/keys.ts';
import { NodeFileTransport, parseFileSystemCapacity } from '../../../src/publish/fileHosting/transport.ts';
import type { FileConnection } from '../../../src/publish/fileHosting/types.ts';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
type Item = { type: 'file' | 'directory' | 'link'; data?: Buffer; target?: string };
const config = (port: number, protocol: FileConnection['protocol'] = 'sftp'): FileConnection => ({ protocol, host: '127.0.0.1', port, username: 'owner', root: '/web', publicUrl: 'https://example.test', auth: 'password', credentialRef: 'fixture', fingerprint: '', allowPlainFtp: false });

async function sftpFixture(options: { rejectAuth?: boolean; stallRead?: boolean; dropWrite?: boolean; growRead?: boolean; hostKey?: string; statvfs?: 'supported' | 'denied' } = {}) {
  const hostKey = options.hostKey ?? generateSshKey('host').privateKey;
  const parsed = ssh2.utils.parseKey(hostKey); if (parsed instanceof Error || Array.isArray(parsed)) throw parsed;
  const items = new Map<string, Item>([['/', { type: 'directory' }], ['/web', { type: 'directory' }], ['/web/index.html', { type: 'file', data: Buffer.from('original') }], ['/elsewhere', { type: 'directory' }], ['/web/link', { type: 'link', target: '/elsewhere' }]]);
  const clients = new Set<ssh2.Connection>(); const mutations: string[] = []; const statvfsPaths: string[] = []; let auth = 0; let reads = 0;
  const server = new ssh2.Server({ hostKeys: [hostKey] }, client => {
    clients.add(client); client.on('error', () => {}); client.on('close', () => clients.delete(client));
    client.on('authentication', ctx => { auth++; if (!options.rejectAuth && ((ctx.method === 'password' && ctx.password === 'fixture-password') || ctx.method === 'publickey')) ctx.accept(); else ctx.reject(); });
    client.on('ready', () => client.on('session', accept => accept().on('sftp', acceptSftp => {
      const stream = acceptSftp(); const handles = new Map<string, { path: string; listingOffset?: number }>(); let seq = 0;
      // ssh2's fixture server has no extension-advertising API: encode actual protocol packets.
      const wire = stream as unknown as { _protocol: { channelData(id: number, payload: Buffer): void }; outgoing: { id: number } };
      if (options.statvfs) {
        const send = wire._protocol.channelData.bind(wire._protocol);
        wire._protocol.channelData = (id, payload) => {
          if (payload.length === 9 && payload[4] === 2) {
            const name = Buffer.from('statvfs@openssh.com'); const version = Buffer.alloc(9 + 4 + name.length + 5);
            payload.copy(version); version.writeUInt32BE(version.length - 4, 0); version.writeUInt32BE(name.length, 9); name.copy(version, 13); version.writeUInt32BE(1, 13 + name.length); version[17 + name.length] = 50;
            send(id, version);
          } else send(id, payload);
        };
      }
      const absolute = (value: string) => posix.resolve('/web', value);
      const attrs = (item: Item) => ({ mode: item.type === 'directory' ? 0o040755 : item.type === 'link' ? 0o120777 : 0o100644, size: item.data?.length ?? 0, uid: 1, gid: 1, atime: 0, mtime: 0 });
      const info = (id: number, path: string) => { const item = items.get(absolute(path)); item ? stream.attrs(id, attrs(item)) : stream.status(id, 2); };
      stream.on('LSTAT', info).on('STAT', info);
      stream.on('REALPATH', (id, path) => { const full = absolute(path); const item = items.get(full); item ? stream.name(id, [{ filename: item.target ?? full, longname: '', attrs: attrs(item) }]) : stream.status(id, 2); });
      stream.on('OPENDIR', (id, path) => { const full = absolute(path); if (items.get(full)?.type !== 'directory') { stream.status(id, 2); return; } const handle = String(++seq); handles.set(handle, { path: full }); stream.handle(id, Buffer.from(handle)); });
      stream.on('READDIR', (id, handle) => { const h = handles.get(handle.toString()); if (!h) { stream.status(id, 4); return; } const list = [...items].filter(([path]) => path !== h.path && posix.dirname(path) === h.path).slice(h.listingOffset ?? 0, (h.listingOffset ?? 0) + 250).map(([path, item]) => ({ filename: posix.basename(path), longname: '', attrs: attrs(item) })); h.listingOffset = (h.listingOffset ?? 0) + list.length; list.length ? stream.name(id, list) : stream.status(id, 1); });
      stream.on('OPEN', (id, path, flags) => { const full = absolute(path); if ((flags & 8) !== 0) { if ((flags & 32) !== 0 && items.has(full)) { stream.status(id, 4); return; } items.set(full, { type: 'file', data: Buffer.alloc(0) }); mutations.push(`open:${full}`); } if (!items.has(full)) { stream.status(id, 2); return; } const handle = String(++seq); handles.set(handle, { path: full }); stream.handle(id, Buffer.from(handle)); });
      stream.on('FSTAT', (id, handle) => { const h = handles.get(handle.toString()); h ? info(id, h.path) : stream.status(id, 4); });
      stream.on('READ', (id, handle, offset, length) => { reads++; if (options.stallRead) return; const data = options.growRead ? Buffer.alloc(100) : items.get(handles.get(handle.toString())?.path ?? '')?.data; if (!data || offset >= data.length) { stream.status(id, 1); return; } stream.data(id, data.subarray(offset, offset + length)); });
      stream.on('WRITE', (id, handle, offset, data) => { const h = handles.get(handle.toString()); if (!h) { stream.status(id, 4); return; } const old = items.get(h.path)?.data ?? Buffer.alloc(0); const next = Buffer.alloc(Math.max(old.length, offset + data.length)); old.copy(next); data.copy(next, offset); items.set(h.path, { type: 'file', data: next }); mutations.push(`write:${h.path}`); if (options.dropWrite) { client.end(); return; } stream.status(id, 0); });
      stream.on('CLOSE', (id, handle) => { handles.delete(handle.toString()); stream.status(id, 0); });
      stream.on('MKDIR', (id, path) => { const full = absolute(path); items.set(full, { type: 'directory' }); mutations.push(`mkdir:${full}`); stream.status(id, 0); });
      stream.on('RENAME', (id, from, to) => { const item = items.get(absolute(from)); if (!item) { stream.status(id, 2); return; } items.set(absolute(to), item); items.delete(absolute(from)); mutations.push(`rename:${from}:${to}`); stream.status(id, 0); });
      stream.on('REMOVE', (id, path) => { const full = absolute(path); if (items.get(full)?.type !== 'file') { stream.status(id, 3); return; } items.delete(full); mutations.push(`remove:${full}`); stream.status(id, 0); });
      stream.on('EXTENDED', (id, name, data: Buffer) => {
        if (!options.statvfs || name !== 'statvfs@openssh.com') { stream.status(id, 8); return; }
        statvfsPaths.push(data.subarray(4, 4 + data.readUInt32BE(0)).toString());
        if (options.statvfs === 'denied') { stream.status(id, 3); return; }
        const result = Buffer.alloc(9 + 11 * 8); result.writeUInt32BE(result.length - 4, 0); result[4] = 201; result.writeUInt32BE(id, 5);
        [4096, 4096, 100, 40, 30, 200, 150, 140, 1, 0, 255].forEach((value, index) => result.writeBigUInt64BE(BigInt(value), 9 + index * 8));
        wire._protocol.channelData(wire.outgoing.id, result);
      });
    })));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(async () => { for (const client of clients) client.end(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address(); if (typeof address !== 'object' || !address) throw new Error('fixture');
  return { connection: { ...config(address.port), fingerprint: fingerprintOf(parsed.getPublicSSH()) }, items, mutations, statvfsPaths, auth: () => auth, reads: () => reads };
}

async function ftpFixture() {
  const sockets = new Set<Socket>(); const commands: string[] = []; let passive: Server | undefined; let dataSocket: Promise<Socket> | undefined; let cwd = '/';
  const files = new Map<string, Buffer>([['/web/index.html', Buffer.from('original')]]); const dirs = new Set(['/', '/web']); let renameFrom = '';
  const listen = async (server: Server) => { await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)); const address = server.address(); if (!address || typeof address !== 'object') throw new Error('fixture'); return address.port; };
  const server = createServer(socket => {
    sockets.add(socket); socket.on('error', () => {}); socket.on('close', () => sockets.delete(socket)); socket.write('220 fixture\r\n'); let text = '';
    socket.on('data', chunk => { text += chunk.toString(); for (;;) { const lineEnd = text.indexOf('\r\n'); if (lineEnd < 0) break; const line = text.slice(0, lineEnd); text = text.slice(lineEnd + 2); const split = line.indexOf(' '); const command = split < 0 ? line : line.slice(0, split); const arg = split < 0 ? '' : line.slice(split + 1); commands.push(command);
      void (async () => { const path = posix.resolve(cwd, arg); const reply = (value: string) => socket.write(value + '\r\n');
        if (command === 'USER') reply('331 password'); else if (command === 'PASS') reply(arg === 'fixture-password' ? '230 logged in' : '530 refused');
        else if (command === 'AUTH') reply('502 no TLS'); else if (['OPTS', 'TYPE', 'STRU'].includes(command)) reply('200 ok');
        else if (command === 'FEAT') reply('211-Features\r\n MLST type*;size*;\r\n211 End');
        else if (command === 'PWD') reply(`257 "${cwd}"`); else if (command === 'CWD') { if (dirs.has(path)) { cwd = path; reply('250 ok'); } else reply('550 missing'); }
        else if (command === 'EPSV') { passive = createServer(); dataSocket = new Promise<Socket>(resolve => passive!.once('connection', peer => { sockets.add(peer); peer.on('error', () => {}); peer.on('close', () => sockets.delete(peer)); resolve(peer); })); const port = await listen(passive); reply(`229 Entering Extended Passive Mode (|||${port}|)`); }
        else if (command === 'MLSD' || command === 'LIST') { reply('150 opening'); const peer = await dataSocket!; const lines = [...dirs].filter(name => name !== path && posix.dirname(name) === path).map(name => `type=dir;size=0; ${posix.basename(name)}`); for (const [name, value] of files) if (posix.dirname(name) === path) lines.push(`type=file;size=${value.length}; ${posix.basename(name)}`); peer.end(lines.join('\r\n') + '\r\n'); passive?.close(); reply('226 done'); }
        else if (command === 'RETR') { const bytes = files.get(path); if (!bytes) { reply('550 missing'); return; } reply('150 opening'); const peer = await dataSocket!; peer.end(bytes); passive?.close(); reply('226 done'); }
        else if (command === 'STOR') { reply('150 opening'); const peer = await dataSocket!; const chunks: Buffer[] = []; peer.on('data', chunk => chunks.push(Buffer.from(chunk))); peer.on('end', () => { files.set(path, Buffer.concat(chunks)); peer.end(); passive?.close(); reply('226 done'); }); }
        else if (command === 'MKD') { dirs.add(path); reply('257 created'); } else if (command === 'RNFR') { renameFrom = path; reply('350 ready'); } else if (command === 'RNTO') { const data = files.get(renameFrom); if (data) { files.set(path, data); files.delete(renameFrom); reply('250 done'); } else reply('550 missing'); }
        else if (command === 'DELE') { files.delete(path); reply('250 done'); } else if (command === 'QUIT') { reply('221 bye'); socket.end(); } else reply('502 unsupported');
      })().catch(() => socket.destroy());
    } });
  });
  const port = await listen(server); cleanup.push(async () => { for (const socket of sockets) socket.destroy(); passive?.close(); await new Promise<void>(resolve => server.close(() => resolve())); });
  return { connection: config(port, 'ftp'), commands, files };
}

describe('file-hosting transport', () => {
  it('returns unsupported for a server without advertised statvfs, with no listing or mutation', async () => {
    const f = await sftpFixture(); const transport = new NodeFileTransport();
    await transport.withSession(f.connection, { password: 'fixture-password' }, async session => {
      expect(session.statvfs).toBeTypeOf('function'); expect(await session.statvfs!()).toBeNull();
    });
    expect(f.mutations).toEqual([]); expect(f.reads()).toBe(0);
  });
  it('reads advertised capacity over pinned SFTP only for the configured root and preserves permission failures', async () => {
    const f = await sftpFixture({ statvfs: 'supported' }); const transport = new NodeFileTransport();
    const result = await transport.withSession(f.connection, { password: 'fixture-password' }, async session => session.statvfs!());
    expect(result).toEqual({ totalBytes: 409600, usedBytes: 245760, availableBytes: 122880, totalInodes: 200, usedInodes: 50 });
    expect(f.statvfsPaths).toEqual(['/web']); expect(f.mutations).toEqual([]); expect(f.reads()).toBe(0);
    const denied = await sftpFixture({ statvfs: 'denied' });
    await expect(transport.withSession(denied.connection, { password: 'fixture-password' }, async session => session.statvfs!())).rejects.toMatchObject({ reason: 'permission_denied' });
  });
  it('parses non-root available capacity separately from free blocks and rejects unsafe or impossible counts', () => {
    const raw = { f_frsize: 4096, f_blocks: 100, f_bfree: 40, f_bavail: 30, f_files: 200, f_ffree: 150 };
    expect(parseFileSystemCapacity(raw)).toEqual({ totalBytes: 409600, usedBytes: 245760, availableBytes: 122880, totalInodes: 200, usedInodes: 50 });
    expect(parseFileSystemCapacity({ ...raw, f_blocks: 100n })).toMatchObject({ totalBytes: 409600 });
    for (const invalid of [{ f_frsize: 0 }, { f_blocks: Number.MAX_SAFE_INTEGER }, { f_bavail: 50 }, { f_bfree: -1 }, { f_ffree: 201 }]) expect(() => parseFileSystemCapacity({ ...raw, ...invalid })).toThrow();
  });
  it('probes without authentication and rejects a changed host before credentials', async () => {
    const f = await sftpFixture(); const transport = new NodeFileTransport();
    expect(await transport.probeFingerprint(f.connection)).toBe(f.connection.fingerprint); expect(f.auth()).toBe(0);
    await expect(transport.withSession({ ...f.connection, fingerprint: generateSshKey('other').fingerprint }, { password: 'fixture-password' }, async () => {})).rejects.toMatchObject({ reason: 'host_changed' }); expect(f.auth()).toBe(0);
  });
  it('reads, stages exclusively, verifies, renames and removes exact files over real SFTP', async () => {
    const f = await sftpFixture(); const transport = new NodeFileTransport();
    await transport.withSession(f.connection, { password: 'fixture-password' }, async session => {
      expect(await session.read('index.html', 32)).toEqual(Buffer.from('original'));
      expect(await session.stat('not-yet/assets/app.js')).toBeNull();
      expect((await session.list('')).map(item => item.name)).toContain('index.html');
      await session.mkdir('assets'); await session.write('assets/.orq-temp', Buffer.from('new'));
      expect(await session.read('assets/.orq-temp', 32)).toEqual(Buffer.from('new'));
      await expect(session.write('assets/.orq-temp', Buffer.from('replace'))).rejects.toMatchObject({ reason: 'already_exists' });
      await session.rename('assets/.orq-temp', 'index.html'); expect(await session.read('index.html', 32)).toEqual(Buffer.from('new'));
      await session.remove('index.html'); expect(await session.stat('index.html')).toBeNull();
    });
    expect(f.items.has('/web/assets')).toBe(true);
  });
  it('rejects traversal, symlinks, directory removal and excessive reads without mutations', async () => {
    const f = await sftpFixture(); const transport = new NodeFileTransport();
    await transport.withSession(f.connection, { password: 'fixture-password' }, async session => {
      for (const path of ['../outside', '/outside', 'x/../index.html', 'x\\y', 'index.html\r\nDELE secret', 'link/secret']) await expect(session.write(path, Buffer.from('bad'))).rejects.toMatchObject({ reason: 'invalid_path' });
      await expect(session.remove('')).rejects.toMatchObject({ reason: 'invalid_path' });
      await expect(session.read('index.html', 2)).rejects.toMatchObject({ reason: 'too_large' });
    }); expect(f.mutations).toEqual([]); expect(f.reads()).toBe(0);
    await expect(transport.withSession({ ...f.connection, root: '/web/link' }, { password: 'fixture-password' }, async () => {})).rejects.toMatchObject({ reason: 'invalid_path' });
  });
  it('supports generated private keys and reports authentication errors without remote text', async () => {
    const f = await sftpFixture(); await new NodeFileTransport().withSession({ ...f.connection, auth: 'key' }, { privateKey: generateSshKey('client').privateKey }, async session => expect(await session.stat('index.html')).toMatchObject({ type: 'file' }));
    const denied = await sftpFixture({ rejectAuth: true }); await expect(new NodeFileTransport().withSession(denied.connection, { password: 'private-value' }, async () => {})).rejects.toMatchObject({ reason: 'authentication', message: 'file_transport_error' });
  });
  it('supports modern ECDSA and RSA-SHA2 server keys', async () => {
    const keys = [generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'pem', type: 'sec1' }).toString(), generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs1' }).toString()];
    for (const hostKey of keys) {
      const f = await sftpFixture({ hostKey }); const transport = new NodeFileTransport();
      expect(await transport.probeFingerprint(f.connection)).toBe(f.connection.fingerprint);
      await transport.withSession(f.connection, { password: 'fixture-password' }, async session => expect(await session.read('index.html', 32)).toEqual(Buffer.from('original')));
    }
  });
  it('bounds directory enumeration and a file that grows after its size was checked', async () => {
    const large = await sftpFixture(); for (let index = 0; index < 10_001; index++) large.items.set(`/web/file-${index}`, { type: 'file', data: Buffer.alloc(0) });
    await expect(new NodeFileTransport().withSession(large.connection, { password: 'fixture-password' }, async session => session.list(''))).rejects.toMatchObject({ reason: 'too_large' });
    const growing = await sftpFixture({ growRead: true });
    await expect(new NodeFileTransport().withSession(growing.connection, { password: 'fixture-password' }, async session => session.read('index.html', 8))).rejects.toMatchObject({ reason: 'too_large' });
  });
  it('serializes concurrent operations and rejects missing roots before any writes', async () => {
    const f = await sftpFixture(); const transport = new NodeFileTransport();
    await transport.withSession(f.connection, { password: 'fixture-password' }, async session => {
      await Promise.all([session.write('queued.tmp', Buffer.from('first')), session.rename('queued.tmp', 'queued.html')]);
      expect(await session.read('queued.html', 32)).toEqual(Buffer.from('first'));
    });
    expect(f.items.has('/web/queued.html')).toBe(true); const before = [...f.mutations];
    await expect(transport.withSession({ ...f.connection, root: '/missing' }, { password: 'fixture-password' }, async session => session.write('no.tmp', Buffer.from('no')))).rejects.toMatchObject({ reason: 'folder_missing' });
    expect(f.mutations).toEqual(before);
  });
  it('distinguishes unknown writes after disconnect and closes on timeout or cancellation', async () => {
    const dropped = await sftpFixture({ dropWrite: true }); await expect(new NodeFileTransport({ timeoutMs: 1500 }).withSession(dropped.connection, { password: 'fixture-password' }, async session => session.write('new.tmp', Buffer.from('new')))).rejects.toMatchObject({ reason: 'outcome_unknown' });
    const stalled = await sftpFixture({ stallRead: true }); await expect(new NodeFileTransport({ timeoutMs: 600 }).withSession(stalled.connection, { password: 'fixture-password' }, async session => session.read('index.html', 32))).rejects.toMatchObject({ reason: 'network' });
    const abort = new AbortController(); abort.abort(); await expect(new NodeFileTransport().withSession(stalled.connection, { password: 'fixture-password' }, async () => {}, abort.signal)).rejects.toMatchObject({ reason: 'aborted' });
  });
  it('requires plain FTP opt-in and never downgrades failed explicit TLS', async () => {
    const f = await ftpFixture(); const transport = new NodeFileTransport();
    await expect(transport.withSession(f.connection, { password: 'fixture-password' }, async () => {})).rejects.toMatchObject({ reason: 'plain_ftp_disabled' }); expect(f.commands).toEqual([]);
    await expect(transport.withSession({ ...f.connection, protocol: 'ftps' }, { password: 'fixture-password' }, async () => {})).rejects.toMatchObject({ reason: 'tls' }); expect(f.commands).toEqual(['AUTH']);
  });
  it('publishes through an opted-in real FTP session with collisions and path guards', async () => {
    const f = await ftpFixture(); const transport = new NodeFileTransport();
    await transport.withSession({ ...f.connection, allowPlainFtp: true }, { password: 'fixture-password' }, async session => {
      expect(await session.read('index.html', 32)).toEqual(Buffer.from('original'));
      expect(await session.stat('not-yet/assets/app.js')).toBeNull();
      await session.write('.orq-temp', Buffer.from('updated')); await expect(session.write('.orq-temp', Buffer.from('bad'))).rejects.toMatchObject({ reason: 'already_exists' });
      expect(await session.read('.orq-temp', 32)).toEqual(Buffer.from('updated')); await session.rename('.orq-temp', 'index.html');
      await expect(session.remove('../other')).rejects.toMatchObject({ reason: 'invalid_path' });
    }); expect(f.files.get('/web/index.html')).toEqual(Buffer.from('updated')); expect(f.commands).not.toContain('RMD');
  });
});
