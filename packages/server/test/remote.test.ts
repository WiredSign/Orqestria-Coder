/**
 * Remote Control (remote/scope.ts, remote/service.ts):
 * - Explicit capability boundary (`allowRemoteRequest`) allowing companion workspace operations
 *   (projects, Agent Hub chat, board, approvals, read-only git diffs, previews) while refusing
 *   host-admin, secret, MCP, filesystem, and self-configuration endpoints (`403 forbidden`).
 * - End-to-end outbound WSS relay + X25519/Ed25519/AES-256-GCM E2EE tunnel into localhost HTTP
 *   without opening any external port, plus immediate disconnect and shellActivity keepAwake.
 */
import { createHash, generateKeyPairSync } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  RemoteOrqestriaClient,
  RemoteProtocolError,
  generateEd25519Identity,
  signRelayTicket,
  verifyRemoteApiSignature,
} from '@orqestria/remote-protocol';
import { createRemoteRelayServer, type RemoteRelayServer } from '../../remote-protocol/src/relay.ts';
import { createHttpServer } from '../src/http.ts';
import * as device from '../src/licence/device.ts';
import { publicKeyOf, signKey } from '../src/licence/key.ts';
import { allowDeviceRequest, allowRemoteRequest } from '../src/remote/scope.ts';
import type { RemoteAccountFetch } from '../src/remote/service.ts';
import { secretFileStore } from '../src/remote/keyStore.ts';
import { shellActivity } from '../src/shellActivity.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

describe('Remote Control capability boundary (allowRemoteRequest)', () => {
  it('allows workspace companion endpoints across projects, chat, board, approvals, and read-only git', () => {
    expect(allowRemoteRequest('GET', '/api/projects')).toBe(true);
    expect(allowRemoteRequest('PUT', '/api/power')).toBe(true);
    expect(allowRemoteRequest('GET', '/api/project-overview')).toBe(true);
    expect(allowRemoteRequest('GET', '/api/events/stream')).toBe(true);
    expect(allowRemoteRequest('GET', '/api/projects/proj-1/board')).toBe(true);
    expect(allowRemoteRequest('GET', '/api/projects/proj-1/chat')).toBe(true);
    expect(allowRemoteRequest('POST', '/api/projects/proj-1/chat')).toBe(true);
    expect(allowRemoteRequest('GET', '/api/chat/conv-1')).toBe(true);
    expect(allowRemoteRequest('POST', '/api/chat-tasks/task-1/answer')).toBe(true);
    expect(allowRemoteRequest('POST', '/api/chat-tasks/task-1/unblock')).toBe(true);
    expect(allowRemoteRequest('GET', '/api/projects/proj-1/approvals')).toBe(true);
    expect(allowRemoteRequest('POST', '/api/approvals/app-1/decision')).toBe(true);
    expect(allowRemoteRequest('GET', '/api/work-items/wi-1')).toBe(true);
    expect(allowRemoteRequest('POST', '/api/work-items/wi-1/resume')).toBe(true);
    expect(allowRemoteRequest('GET', '/api/projects/proj-1/git/status')).toBe(true);
    expect(allowRemoteRequest('GET', '/api/projects/proj-1/git/changes/diff')).toBe(true);
    expect(allowRemoteRequest('GET', '/api/attachments/att-1/content')).toBe(true);
  });

  it('fails closed on host-level, secret, MCP, filesystem, git-push, and remote-settings endpoints', () => {
    expect(allowRemoteRequest('POST', '/api/projects')).toBe(false);
    expect(allowRemoteRequest('POST', '/api/projects/proj-1/open-folder')).toBe(false);
    expect(allowRemoteRequest('GET', '/api/fs/folders')).toBe(false);
    expect(allowRemoteRequest('POST', '/api/projects/proj-1/mcp/install')).toBe(false);
    expect(allowRemoteRequest('GET', '/api/mcp/installs')).toBe(false);
    expect(allowRemoteRequest('GET', '/api/projects/proj-1/keys')).toBe(false);
    expect(allowRemoteRequest('PUT', '/api/projects/proj-1/keys/OPENAI_API_KEY')).toBe(false);
    expect(allowRemoteRequest('GET', '/api/settings')).toBe(false);
    expect(allowRemoteRequest('PATCH', '/api/settings')).toBe(false);
    expect(allowRemoteRequest('GET', '/api/licence')).toBe(false);
    expect(allowRemoteRequest('GET', '/api/integrations/telegram')).toBe(false);
    expect(allowRemoteRequest('POST', '/api/projects/proj-1/git/push')).toBe(false);
    expect(allowRemoteRequest('GET', '/api/remote')).toBe(false);
    expect(allowRemoteRequest('PUT', '/api/remote')).toBe(false);
    expect(allowRemoteRequest('POST', '/api/remote/disconnect')).toBe(false);
  });
});

describe('Phone access boundary (allowDeviceRequest): a passkey-signed phone works like the person at the computer', () => {
  it('allows every desktop function: settings, team, skills, catalog, MCP, keys, publish, licence and git', () => {
    for (const [method, path] of [
      ['GET', '/api/settings'], ['PATCH', '/api/settings'], ['GET', '/api/agents'], ['POST', '/api/projects'],
      ['GET', '/api/mcp/installs'], ['POST', '/api/projects/p1/mcp/install'], ['GET', '/api/projects/p1/keys'],
      ['PUT', '/api/projects/p1/keys/OPENAI_API_KEY'], ['GET', '/api/licence'], ['GET', '/api/integrations/telegram'],
      ['POST', '/api/projects/p1/git/push'], ['GET', '/api/dashboard'], ['GET', '/api/browser/passwords'],
      ['GET', '/api/projects/p1/chat'], ['PUT', '/api/power'],
    ] as const) expect(allowDeviceRequest(method, path), `${method} ${path}`).toBe(true);
  });

  it('keeps three things closed: remote and phone access, new owner credentials, and the computer\'s folders', () => {
    for (const [method, path] of [
      ['GET', '/api/remote'], ['PUT', '/api/remote'], ['POST', '/api/remote/pair'], ['DELETE', '/api/remote'],
      ['GET', '/api/phone'], ['PUT', '/api/phone'], ['POST', '/api/phone/pairings'], ['POST', '/api/phone/pairings/x/decision'],
      ['DELETE', '/api/phone/devices/d1'], ['DELETE', '/api/phone/devices'],
      ['POST', '/api/owner-session'], ['GET', '/api/external-access'], ['POST', '/api/external-access'],
      ['GET', '/api/fs/folders'], ['POST', '/api/setup/folder'], ['POST', '/api/setup/choose-folder'],
      ['POST', '/api/projects/p1/open-folder'], ['GET', '/api/remote/../settings'],
    ] as const) expect(allowDeviceRequest(method, path), `${method} ${path}`).toBe(false);
  });

  it('the loopback server accepts the device channel only with its own secret and applies this boundary', async () => {
    const home = scratchDir();
    const rt = makeRuntime(home);
    const token = 'owner-secret-token-device';
    const server = createHttpServer(rt, { token });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    onTestFinished(async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      rt.close();
      cleanup(home);
    });
    const port = (server.address() as AddressInfo).port;
    const up = rt.remote.localUpstream()!;
    expect(up.deviceSecret).toBeTruthy();
    expect(up.deviceSecret).not.toBe(up.channelSecret);
    const call = (path: string, headers: Record<string, string>) =>
      fetch(`http://127.0.0.1:${port}${path}`, { headers: { Authorization: `Bearer ${token}`, ...headers } }).then((r) => r.status);
    expect(await call('/api/agents', { 'x-orqestria-device-channel': up.deviceSecret })).toBe(200);
    expect(await call('/api/remote', { 'x-orqestria-device-channel': up.deviceSecret })).toBe(403);
    expect(await call('/api/fs/folders', { 'x-orqestria-device-channel': up.deviceSecret })).toBe(403);
    expect(await call('/api/agents', { 'x-orqestria-device-channel': 'forged' })).toBe(403);
    // The old relay channel keeps its narrow list.
    expect(await call('/api/mcp/installs', { 'x-orqestria-remote-channel': up.channelSecret })).toBe(403);
  });
});

describe('RemoteControlService E2EE relay integration', () => {
  let dir: string | undefined;
  let relay: RemoteRelayServer | null = null;
  const runtimes: Runtime[] = [];
  const servers: Array<{ close(cb?: () => void): void }> = [];

  afterEach(async () => {
    for (const rt of runtimes.splice(0)) rt.close();
    for (const s of servers.splice(0)) {
      (s as { closeAllConnections?: () => void }).closeAllConnections?.();
      await new Promise<void>((r) => s.close(() => r()));
    }
    await relay?.close();
    relay = null;
    if (dir) cleanup(dir);
    dir = undefined;
  });

  it.each(['phone', 'browser', 'pair', 'offline'])('rechecks an ended paid period on %s access without blocking Solo', async (via) => {
    dir = scratchDir();
    const issuer = generateKeyPairSync('ed25519');
    const now = Math.floor(Date.now() / 1000);
    const claims = { sn: '7K2M9QXP', src: 'stripe', dev: 'host-a', hw: 'test-hw', iat: now - 100 };
    const expired = signKey({ ...claims, plan: 'remote', exp: now - 1 }, 'test', issuer.privateKey);
    const renewed = signKey({ ...claims, iat: now, plan: 'team', exp: now + 864000 }, 'test', issuer.privateKey);
    const identity = vi.spyOn(device, 'loadDevice').mockReturnValue({ id: claims.dev, name: 'Host', hw: claims.hw });
    onTestFinished(() => { identity.mockRestore(); });
    const registrations: string[] = [];
    const rt = makeRuntime(dir, {}, {
      licence: { required: false, trusted: [{ kid: 'test', publicKey: publicKeyOf(issuer.privateKey) }] },
      remoteKeyStore: secretFileStore(dir),
      remoteFetch: async (url, init) => {
        if (url.endsWith('/register')) registrations.push(JSON.parse(init.body!).licence);
        return { status: 200, ok: true, json: async () => ({ subjectId: 'host-one', plan: 'team' }) };
      },
    });
    runtimes.push(rt);
    expect(rt.licence.install(expired).status).toBe('ended');
    const refresh = vi.spyOn(rt.licenceAccount, 'refresh').mockResolvedValue(via === 'offline' ? null : renewed);
    const phone = () => rt.remote.accountCall('POST', '/api/v1/remote/access');
    const browser = () => rt.remote.update({ enabled: true }, 'owner');
    expect(rt.licence.allowsAgents()).toBe(true);
    expect(refresh).not.toHaveBeenCalled();
    if (via === 'offline') {
      const attempts = await Promise.allSettled([phone(), browser(), phone()]);
      expect(attempts.map(r => r.status)).toEqual(['rejected', 'rejected', 'rejected']);
      expect(registrations).toEqual([]);
      expect(rt.licence.state().status).toBe('ended');
    } else {
      if (via === 'phone') expect((await phone()).status).toBe(200);
      if (via === 'browser') expect((await browser()).enabled).toBe(true);
      if (via === 'pair') expect((await rt.remote.refreshPairing('owner')).qrSvg).toBeTruthy();
      expect(registrations).toEqual([renewed]);
      expect(rt.licence.state()).toMatchObject({ status: 'valid', plan: 'team' });
    }
    expect(refresh).toHaveBeenCalledExactlyOnceWith(expired);
    expect(rt.licence.allowsAgents()).toBe(true);
  });

  it.each(['local', 'account'])('disconnects via %s, pairs with Ed25519 proof-of-possession, opens outbound E2EE session, enforces 403 scope, streams SSE, and disconnects cleanly', async (cause) => {
    dir = scratchDir();
    const relayIssuer = await generateEd25519Identity();
    relay = await createRemoteRelayServer({
      port: 0,
      trustedKeys: [{ kid: 'relay-k1', publicKey: relayIssuer.publicKey }],
    });
    const wsBase = `ws://127.0.0.1:${relay.port}`;

    // Sign a valid perpetual licence (even with past support date, perpetual licences remain valid for Remote Control).
    const licenceIssuer = generateKeyPairSync('ed25519');
    const licenceKeyText = signKey(
      { sn: '7K2M9QXP', src: 'stripe', iat: 1_750_000_000, plan: 'perpetual', sup: 1_780_000_000 },
      'lic-k1',
      licenceIssuer.privateKey,
    );

    let registeredPubKey: string | null = null;
    let ticketMints = 0;
    let revoked = false;
    let accountDown = false;
    let refusedChecks = 0;

    const remoteFetch: RemoteAccountFetch = async (url, init) => {
      const parsed = new URL(url);
      const rawBody = typeof init.body === 'string' ? init.body : '';
      const headers = new Headers(init.headers as Record<string, string>);
      const pubKey = headers.get('x-orqestria-remote-key') ?? registeredPubKey ?? '';
      const ts = Number(headers.get('x-orqestria-remote-timestamp') ?? '0');
      const nonce = headers.get('x-orqestria-remote-nonce') ?? '';
      const sig = headers.get('x-orqestria-remote-signature') ?? '';
      const bodySha256 = createHash('sha256').update(rawBody).digest('hex');

      const purpose = parsed.pathname.endsWith('/register') || parsed.pathname.endsWith('/challenge') ? 'challenge' : 'device_request';
      const sigValid = await verifyRemoteApiSignature(
        pubKey,
        purpose,
        [init.method ?? 'POST', parsed.pathname, String(ts), nonce, bodySha256],
        sig,
      );
      if (!sigValid) {
        return { ok: false, status: 401, json: async () => ({ error: 'invalid_signature' }) };
      }

      const payload = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      if (parsed.pathname === '/api/v1/remote/devices/register') {
        registeredPubKey = String(payload.publicKey);
        ticketMints += 1;
        const nowSec = Math.floor(Date.now() / 1000);
        const ticket = await signRelayTicket(
          { jti: `dev-ticket-${ticketMints}`, role: 'device', sub: 'rd_mac_01', iat: nowSec, exp: nowSec + 60 },
          'relay-k1',
          relayIssuer.secret,
        );
        return {
          ok: true,
          status: 200,
          json: async () => ({
            subjectId: 'rd_mac_01',
            licenceId: 'ORQ-7K2M-9QXP',
            deviceName: String(payload.deviceName ?? 'gabor-macbook-pro'),
            ticket,
            wsUrl: `${wsBase}/ws/remote/device`,
          }),
        };
      }

      if (parsed.pathname === '/api/v1/remote/devices/unpair' && headers.get('x-orqestria-remote-subject') === 'rd_mac_01') {
        revoked = true;
        return { ok: true, status: 204, json: async () => null };
      }
      if (parsed.pathname === '/api/v1/remote/access') {
        if (accountDown) { refusedChecks++; if (refusedChecks % 2) throw new Error('offline'); return { ok: false, status: 503, json: async () => ({}) }; }
        return { ok: !revoked, status: revoked ? 403 : 200, json: async () => ({ plan: 'remote', subjectId: 'rd_mac_01' }) };
      }
      if (parsed.pathname === '/api/v1/remote/devices/ticket') {
        ticketMints += 1;
        const nowSec = Math.floor(Date.now() / 1000);
        const ticket = await signRelayTicket(
          { jti: `dev-ticket-${ticketMints}`, role: 'device', sub: 'rd_mac_01', iat: nowSec, exp: nowSec + 60 },
          'relay-k1',
          relayIssuer.secret,
        );
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ticket,
            wsUrl: `${wsBase}/ws/remote/device`,
            expiresAt: new Date((nowSec + 60) * 1000).toISOString(),
          }),
        };
      }

      return { ok: false, status: 404, json: async () => ({ error: 'not_found' }) };
    };

    const rt = makeRuntime(
      dir,
      {},
      {
        licence: {
          required: false,
          trusted: [{ kid: 'lic-k1', publicKey: publicKeyOf(licenceIssuer.privateKey) }],
        },
        remoteFetch,
        remoteKeyStore: secretFileStore(dir),
        remoteAccountUrl: 'https://orqestria.com',
        remotePollMs: 40,
      },
    );
    runtimes.push(rt);
    rt.licence.activate(licenceKeyText);

    const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Orqestria App' }, 'test');
    const ownerToken = 'owner-secret-token-123456';
    const httpServer = createHttpServer(rt, { token: ownerToken });
    servers.push(httpServer);
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
    const localPort = (httpServer.address() as AddressInfo).port;

    const localApi = async <T>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> => {
      const res = await fetch(`http://127.0.0.1:${localPort}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${ownerToken}`,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, data: (await res.json()) as T };
    };

    // 1. Enable Remote Control + Prevent Sleep via local API -> immediately registers & opens WSS with permanent QR!
    const enabledRes = await localApi<{
      enabled: boolean;
      preventSleep: boolean;
      deviceName: string;
      state: string;
      publicKey: string | null;
      shareUrl: string | null;
      qrSvg: string | null;
    }>('PUT', '/api/remote', {
      enabled: true,
      preventSleep: true,
      deviceName: 'gabor-macbook-pro',
    });
    expect(enabledRes.status).toBe(200);
    expect(enabledRes.data.enabled).toBe(true);
    expect(enabledRes.data.preventSleep).toBe(true);
    expect(enabledRes.data.shareUrl).toMatch(/^https:\/\/orqestria\.com\/r\/rd_mac_01#pk=[A-Za-z0-9_-]{43}&psk=[A-Za-z0-9_-]{43}$/);
    expect(enabledRes.data.qrSvg).toContain('<svg');
    expect(shellActivity(rt).remote.keepAwake).toBe(true);

    const frag = new URLSearchParams(new URL(enabledRes.data.shareUrl!).hash.slice(1));
    const qrPsk = frag.get('psk')!;

    for (let i = 0; i < 50 && !relay.onlineDevices().includes('rd_mac_01'); i++) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(relay.onlineDevices()).toContain('rd_mac_01');

    // 2. Stolen-account client WITHOUT the QR `#psk` secret fails closed during E2EE handshake!
    const nowSec = Math.floor(Date.now() / 1000);
    const badTicket = await signRelayTicket(
      {
        jti: 'client-ticket-no-psk',
        role: 'client',
        sub: 'rd_mac_01',
        sid: 'sid_attacker_1',
        clientLabel: 'Attacker Browser',
        iat: nowSec,
        exp: nowSec + 60,
      },
      'relay-k1',
      relayIssuer.secret,
    );
    await expect(
      RemoteOrqestriaClient.connect({
        wsUrl: `${wsBase}/ws/remote/client`,
        ticket: badTicket,
        sid: 'sid_attacker_1',
        expectedDevicePublicKey: registeredPubKey!,
      }),
    ).rejects.toThrow();

    // 3. Connect a remote companion client WITH `#pk=` and `#psk=` from the Mac QR code.
    const clientTicket = await signRelayTicket(
      {
        jti: 'client-ticket-1',
        role: 'client',
        sub: 'rd_mac_01',
        sid: 'sid_iphone_1',
        clientLabel: 'Safari · iPhone',
        iat: nowSec,
        exp: nowSec + 60,
      },
      'relay-k1',
      relayIssuer.secret,
    );

    const client = await RemoteOrqestriaClient.connect({
      wsUrl: `${wsBase}/ws/remote/client`,
      ticket: clientTicket,
      sid: 'sid_iphone_1',
      expectedDevicePublicKey: registeredPubKey!,
      psk: qrPsk,
      locale: 'hu',
    });

    // Connected client is visible locally and in shellActivity.
    const statusView = await localApi<{ connectedClients: number; sessions: Array<{ label: string }> }>('GET', '/api/remote');
    expect(statusView.data.connectedClients).toBe(1);
    expect(statusView.data.sessions[0]?.label).toBe('Safari · iPhone');
    expect(shellActivity(rt).remote.connectedClients).toBe(1);

    // 4. Allowed calls succeed over E2EE.
    const remoteProjects = await client.projects();
    expect(remoteProjects.some((p) => p.id === project.id && p.name === 'Orqestria App')).toBe(true);

    const board = await client.board(project.id);
    expect(board).toBeTruthy();

    // Live SSE event stream works over E2EE.
    const seenEvents: Array<Record<string, unknown>> = [];
    const unsubscribe = client.subscribeProjectEvents(project.id, 0, (_id, ev) => {
      seenEvents.push(ev);
    });
    await client.requestJson('POST', `/api/projects/${project.id}/work-items`, {
      type: 'task',
      title: 'Fix mobile header alignment',
      description: 'Test remote task creation',
    });
    for (let i = 0; i < 30 && !seenEvents.some((e) => e.type === 'work_item.created'); i++) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(seenEvents.some((e) => e.type === 'work_item.created')).toBe(true);
    expect(rt.events.readAfter({ projectId: project.id }).find(e => e.type === 'work_item.created')?.actor).toBe('owner');
    unsubscribe();

    // 5. Blocked local-only routes fail closed with 403 forbidden over the remote channel!
    await expect(client.requestJson('GET', '/api/fs/folders')).rejects.toBeInstanceOf(RemoteProtocolError);
    await expect(client.requestJson('GET', '/api/settings')).rejects.toThrow();
    await expect(client.requestJson('GET', '/api/remote')).rejects.toThrow();
    await expect(client.requestJson('PUT', `/api/projects/${project.id}/keys/SECRET_KEY`, { value: 'abc' })).rejects.toThrow();

    // A short account outage (no answer, then 503) leaves the confirmed connection alone.
    accountDown = true;
    await expect.poll(() => refusedChecks, { timeout: 3000 }).toBeGreaterThanOrEqual(3);
    expect(relay.onlineDevices()).toContain('rd_mac_01');
    expect((await client.projects()).length).toBeGreaterThan(0);
    accountDown = false;

    // 6. Local Disconnect immediately terminates active E2EE sessions.
    let closedStatus = false;
    if (cause === 'account') {
      revoked = true;
      for (let i = 0; i < 30 && relay.onlineDevices().includes('rd_mac_01'); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(relay.onlineDevices()).not.toContain('rd_mac_01');
    } else {
      const disconnectRes = await localApi<{ connectedClients: number }>('POST', '/api/remote/disconnect', {});
      expect(disconnectRes.status).toBe(200);
      expect(disconnectRes.data.connectedClients).toBe(0);
    }
    for (let i = 0; i < 20 && !closedStatus; i++) {
      try {
        await client.projects();
        await new Promise((r) => setTimeout(r, 25));
      } catch {
        closedStatus = true;
      }
    }
    expect(closedStatus).toBe(true);
    client.close();
    if (cause === 'local') {
      const rotated = await localApi<{ publicKey: string; shareUrl: string }>('POST', '/api/remote/pair', {});
      expect(rotated.status).toBe(200);
      expect(rotated.data.publicKey).toBe(enabledRes.data.publicKey);
      expect(rotated.data.shareUrl).not.toBe(enabledRes.data.shareUrl);
      expect((await localApi('DELETE', '/api/remote')).status).toBe(200);
      expect(revoked).toBe(true);
    }
  });

  it('normalises /api/v1 account URLs and self-heals a missing pairing challenge so QR and link appear automatically', async () => {
    dir = scratchDir();
    const licenceIssuer = generateKeyPairSync('ed25519');
    const licenceKeyText = signKey(
      { sn: '1SKJZMMA', src: 'stripe', iat: 1_750_000_000, plan: 'trial', exp: 4_102_444_799 },
      'lic-k1',
      licenceIssuer.privateKey,
    );

    const requestedUrls: string[] = [];
    const remoteFetch: RemoteAccountFetch = async (url) => {
      requestedUrls.push(url);
      const parsed = new URL(url);
      if (parsed.pathname === '/api/v1/remote/devices/register') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            subjectId: 'rd_healed_01',
            licenceId: '1SKJZMMA',
            deviceName: 'macbook-pro-2',
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({ error: 'not_found' }) };
    };

    const keyStore = secretFileStore(dir);
    const preIdentity = await generateEd25519Identity();
    await keyStore.write(preIdentity.secret);

    // Pre-seed legacy 2-part secret + enabled=true + subjectId=null, and pass ACCOUNT_API (/api/v1).
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    mkdirSync(join(dir, 'home'), { recursive: true });
    writeFileSync(
      join(dir, 'home', 'remote-control.json'),
      JSON.stringify({
        enabled: true,
        deviceName: 'macbook-pro-2',
        publicKey: preIdentity.publicKey,
        subjectId: null,
        licenceId: '1SKJZMMA',
        challenge: null,
      }),
    );

    const rt = makeRuntime(
      dir,
      {},
      {
        licence: {
          required: false,
          trusted: [{ kid: 'lic-k1', publicKey: publicKeyOf(licenceIssuer.privateKey) }],
        },
        remoteFetch,
        remoteKeyStore: keyStore,
        remoteAccountUrl: 'https://orqestria.com/api/v1',
        remotePollMs: 30,
      },
    );
    runtimes.push(rt);
    rt.licence.activate(licenceKeyText);
    rt.remote.start();

    let healed = await rt.remote.view();
    for (let i = 0; i < 40 && !healed.qrSvg; i++) {
      await new Promise((r) => setTimeout(r, 25));
      healed = await rt.remote.view();
    }

    expect(requestedUrls.some((u) => u.includes('/api/v1/api/v1/'))).toBe(false);
    expect(requestedUrls).toContain('https://orqestria.com/api/v1/remote/devices/register');
    expect(healed.shareUrl).toMatch(new RegExp(`^https://orqestria\\.com/r/rd_healed_01#pk=${preIdentity.publicKey}&psk=[A-Za-z0-9_-]{43}$`));
    expect(healed.qrSvg).toContain('<svg');
  });
});
