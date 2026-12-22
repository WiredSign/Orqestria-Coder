import { createHash } from 'node:crypto';
import { generateDeviceSecret, generateEd25519Identity, verifyRemoteApiSignature } from '@orqestria/remote-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mountRemoteApp } from '../src/app.ts';
import { NativeMobileHostAdapter, WebAccountHostAdapter, type RemoteClientLike } from '../src/host.ts';

const tick = () => new Promise((r) => setTimeout(r, 0));

function makeFakeClient(): RemoteClientLike & {
  sendChatMessage: ReturnType<typeof vi.fn>;
  decideApproval: ReturnType<typeof vi.fn>;
  gitChangesDiff: ReturnType<typeof vi.fn>;
} {
  return {
    fingerprint: 'ABCD-EFGH-JKLM',
    projects: vi.fn(async () => [
      { id: 'proj-1', name: 'Orqestria Cloud', defaultBranch: 'main', status: 'active' },
    ]),
    conversations: vi.fn(async () => [
      { id: 'conv-1', title: 'Landing page polish', updatedAt: '2026-11-10T18:00:00.000Z' },
    ]),
    conversation: vi.fn(async () => ({
      conversation: { id: 'conv-1', title: 'Landing page polish' },
      messages: [
        { id: 'msg-1', role: 'user', content: 'Check the mobile header spacing' },
        { id: 'msg-2', role: 'assistant', content: 'Updated padding and verified responsive breakpoints.' },
      ],
      tasks: [],
    })),
    sendChatMessage: vi.fn(async (_projectId: string, input: { conversationId?: string; message: string }) => ({
      conversation: { id: input.conversationId ?? 'conv-1', title: 'Landing page polish' },
      messages: [
        { id: 'msg-1', role: 'user', content: 'Check the mobile header spacing' },
        { id: 'msg-2', role: 'assistant', content: 'Updated padding and verified responsive breakpoints.' },
        { id: 'msg-3', role: 'user', content: input.message },
      ],
    })),
    answerChatTask: vi.fn(async () => ({})),
    unblockChatTask: vi.fn(async () => ({})),
    approvals: vi.fn(async () => [
      { id: 'appr-1', title: 'Merge feature/auth into main', summary: 'All 42 checks green', state: 'pending' },
    ]),
    decideApproval: vi.fn(async () => ({ id: 'appr-1', state: 'approved' })),
    board: vi.fn(async () => ({
      lastEventId: 12,
      cards: [
        { id: 'wi-1', title: 'Implement PKCE endpoint', state: 'running' },
        { id: 'wi-2', title: 'Add unit tests', state: 'done' },
      ],
    })),
    gitChanges: vi.fn(async () => [
      { scope: 'checkout', branch: 'main', files: [{ status: 'M ', path: 'src/auth.ts' }] },
    ]),
    gitChangesDiff: vi.fn(async () => ({
      patch: '@@ -1,2 +1,3 @@\n export function verify() {\n+  return true;\n }',
      truncated: false,
    })),
    subscribeProjectEvents: vi.fn(() => () => undefined),
    close: vi.fn(),
  };
}

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
  location.hash = '';
  vi.restoreAllMocks();
});

describe('WebAccountHostAdapter & NativeMobileHostAdapter', () => {
  it('pins #pk and #psk from QR fragment, strips URL hash, re-pins on fresh QR scan, and flags unverified server key changes', async () => {
    const dev1 = await generateDeviceSecret();
    const dev2 = await generateDeviceSecret();
    location.hash = `#pk=${dev1.publicKey}&psk=${dev1.psk}`;

    const adapter = new WebAccountHostAdapter({
      ticketUrl: (id) => `/account/remote/devices/${id}/ticket`,
      csrfToken: 'csrf-123',
      storage: localStorage,
    });

    const first = await adapter.resolveDevicePublicKey('dev-1');
    expect(first).toEqual({ publicKey: dev1.publicKey, psk: dev1.psk, keyChanged: false });
    expect(location.hash).toBe('');

    // Subsequent visit without URL hash still resolves both pinned publicKey and psk
    const second = await adapter.resolveDevicePublicKey('dev-1');
    expect(second).toEqual({ publicKey: dev1.publicKey, psk: dev1.psk, keyChanged: false });

    // Server hinting a different publicKey WITHOUT a fresh QR #psk scan triggers keyChanged warning
    const unverifiedChange = await adapter.resolveDevicePublicKey('dev-1', dev2.publicKey);
    expect(unverifiedChange).toEqual({ publicKey: dev2.publicKey, psk: dev1.psk, keyChanged: true });

    // Scanning a brand-new QR code (#pk + #psk) after desktop key rotation seamlessly updates both keys
    location.hash = `#pk=${dev2.publicKey}&psk=${dev2.psk}`;
    const rotated = await adapter.resolveDevicePublicKey('dev-1');
    expect(rotated).toEqual({ publicKey: dev2.publicKey, psk: dev2.psk, keyChanged: false });
  });

  it('enforces App Store 3.1.1 (allowBillingLinks = false) and signs PKCE + controller API requests with Ed25519', async () => {
    const controllerKey = await generateEd25519Identity();
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init: init ?? {} });
      return new Response(JSON.stringify({ controllerId: 'ctrl-1', wsUrl: 'wss://orqestria.com/ws/remote', ticket: 'tok', sid: 'sid-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const adapter = new NativeMobileHostAdapter({
      platform: 'ios',
      apiBaseUrl: 'https://orqestria.com',
      getControllerIdentity: async () => controllerKey,
      getSubjectId: async () => 'ctrl-1',
      setSubjectId: async () => undefined,
      getPinnedDeviceKey: async () => null,
      setPinnedDeviceKey: async () => undefined,
      biometricUnlock: async () => true,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(adapter.allowBillingLinks).toBe(false);
    await adapter.fetchRelayTicket('dev-42');
    expect(calls).toHaveLength(1);
    const req = calls[0]!;
    expect(req.url).toBe('https://orqestria.com/api/v1/remote/devices/dev-42/ticket');
    const headers = req.init.headers as Record<string, string>;
    expect(headers['X-Orqestria-Remote-Key']).toBe(controllerKey.publicKey);
    expect(headers['X-Orqestria-Remote-Subject']).toBe('ctrl-1');

    const bodySha256 = createHash('sha256').update(String(req.init.body ?? ''), 'utf8').digest('hex');
    const valid = await verifyRemoteApiSignature(
      controllerKey.publicKey,
      'controller_request',
      [
        'POST',
        '/api/v1/remote/devices/dev-42/ticket',
        headers['X-Orqestria-Remote-Timestamp']!,
        headers['X-Orqestria-Remote-Nonce']!,
        bodySha256,
      ],
      headers['X-Orqestria-Remote-Signature']!,
    );
    expect(valid).toBe(true);
  });
});

describe('Remote Control Companion UI (mountRemoteApp)', () => {
  it('blocks behind biometric gate on mobile until unlocked and renders zero billing/pricing links', async () => {
    const deviceKey = await generateEd25519Identity();
    const controllerKey = await generateEd25519Identity();
    let unlocked = false;
    const fakeClient = makeFakeClient();

    const adapter = new NativeMobileHostAdapter({
      platform: 'ios',
      apiBaseUrl: 'https://orqestria.com',
      getControllerIdentity: async () => controllerKey,
      getSubjectId: async () => 'ctrl-1',
      setSubjectId: async () => undefined,
      getPinnedDeviceKey: async () => deviceKey.publicKey,
      setPinnedDeviceKey: async () => undefined,
      biometricUnlock: vi.fn(async () => unlocked),
      fetchImpl: vi.fn(async () => new Response(JSON.stringify({ wsUrl: 'wss://orqestria.com/ws/remote', ticket: 't', sid: 's' }))) as unknown as typeof fetch,
    });

    const root = document.body.appendChild(document.createElement('div'));
    const handle = await mountRemoteApp(root, {
      deviceId: 'dev-1',
      deviceName: 'Mac Studio',
      adapter,
      connectClient: async () => fakeClient,
    });

    expect(root.textContent).toContain('Unlock with Face ID');
    // Strict App Store 3.1.1 check: no external purchase / billing / checkout links
    for (const a of root.querySelectorAll('a')) {
      expect(a.href).not.toMatch(/pricing|checkout|stripe|buy|subscribe/i);
    }

    unlocked = true;
    root.querySelector<HTMLButtonElement>('.rui-unlock-btn')!.click();
    await vi.waitFor(() => expect(root.textContent).toContain('Landing page polish'));
    expect(root.textContent).toContain('ABCD-EFGH-JKLM');
    handle.destroy();
  });

  it('drives Agent Hub chat, 1-tap Approvals, Board tasks and Git diff viewer over E2EE client with QR #psk', async () => {
    const deviceKey = await generateDeviceSecret();
    location.hash = `#pk=${deviceKey.publicKey}&psk=${deviceKey.psk}`;
    const fakeClient = makeFakeClient();
    const connectSpy = vi.fn(async () => fakeClient);

    const adapter = new WebAccountHostAdapter({
      ticketUrl: (id) => `/account/remote/devices/${id}/ticket`,
      csrfToken: 'csrf-123',
      storage: localStorage,
      fetchImpl: vi.fn(async () => new Response(JSON.stringify({ wsUrl: 'wss://orqestria.com/ws/remote', ticket: 't', sid: 's' }))) as unknown as typeof fetch,
    });

    const root = document.body.appendChild(document.createElement('div'));
    const handle = await mountRemoteApp(root, {
      deviceId: 'dev-1',
      deviceName: 'MacBook Pro',
      adapter,
      connectClient: connectSpy,
    });
    expect(connectSpy).toHaveBeenCalledWith(expect.objectContaining({
      expectedDevicePublicKey: deviceKey.publicKey,
      psk: deviceKey.psk,
    }));

    // 1. Agent Hub tab
    expect(root.textContent).toContain('Updated padding and verified responsive breakpoints.');
    const input = root.querySelector<HTMLTextAreaElement>('.rui-composer textarea')!;
    input.value = 'Ship the dark mode fix too';
    root.querySelector<HTMLFormElement>('form.rui-composer')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await tick();
    expect(fakeClient.sendChatMessage).toHaveBeenCalledWith('proj-1', expect.objectContaining({
      conversationId: 'conv-1',
      message: 'Ship the dark mode fix too',
    }));

    // 2. Waiting for you (Approvals) tab
    root.querySelector<HTMLButtonElement>('button[data-tab="inbox"]')!.click();
    await vi.waitFor(() => expect(root.textContent).toContain('Merge feature/auth into main'));
    root.querySelector<HTMLButtonElement>('button.rui-approve-btn')!.click();
    await tick();
    expect(fakeClient.decideApproval).toHaveBeenCalledWith('appr-1', 'approve', undefined);

    // 3. Board tab
    root.querySelector<HTMLButtonElement>('button[data-tab="board"]')!.click();
    await vi.waitFor(() => expect(root.textContent).toContain('Implement PKCE endpoint'));

    // 4. Changes (Git diff) tab
    root.querySelector<HTMLButtonElement>('button[data-tab="changes"]')!.click();
    await vi.waitFor(() => expect(root.textContent).toContain('src/auth.ts'));
    root.querySelector<HTMLButtonElement>('button.rui-file-btn')!.click();
    await vi.waitFor(() => expect(root.textContent).toContain('export function verify()'));
    expect(fakeClient.gitChangesDiff).toHaveBeenCalledWith('proj-1', 'checkout', 'src/auth.ts');

    handle.destroy();
  });
});
