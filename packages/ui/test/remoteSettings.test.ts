import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderRemoteSettings } from '../app/remoteSettings';
import { ApiError, type OrqestriaClient, type PhoneView, type RemoteInput, type RemoteView } from '../src/client/api';

const tick = () => new Promise((r) => setTimeout(r, 0));

const SAMPLE_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 29 29"><rect width="29" height="29" fill="#fff"/><path d="M0 0h7v7H0z" fill="#000"/></svg>';

function makeView(over: Partial<RemoteView> = {}): RemoteView {
  return {
    enabled: true,
    preventSleep: false,
    deviceName: 'macbook-pro-local',
    state: 'online',
    subjectId: 'dev-1',
    publicKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    fingerprint: 'ABCD-EFGH-JKLM',
    shareUrl: 'https://orqestria.com/account/remote/devices/dev-1#pk=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    qrSvg: SAMPLE_SVG,
    pairingCode: null,
    connectedClients: 1,
    sessions: [{ sid: 'sess-1', label: 'iPhone 17 Pro', connectedAt: '2026-11-10T18:00:00.000Z' }],
    problem: null,
    ...over,
  };
}

function fakeClient(initial: RemoteView, over: Record<string, unknown> = {}) {
  let current = initial;
  return {
    remote: vi.fn(async () => current),
    saveRemote: vi.fn(async (input: RemoteInput): Promise<RemoteView> => {
      current = {
        ...current,
        ...(input.enabled === undefined ? {} : { enabled: input.enabled, state: input.enabled ? 'online' : 'disabled' }),
        ...(input.preventSleep === undefined ? {} : { preventSleep: input.preventSleep }),
        ...(input.deviceName === undefined ? {} : { deviceName: input.deviceName }),
      };
      return current;
    }),
    pairRemote: vi.fn(async (): Promise<RemoteView> => current),
    disconnectRemote: vi.fn(async (): Promise<RemoteView> => {
      current = { ...current, connectedClients: 0, sessions: [] };
      return current;
    }),
    unpairRemote: vi.fn(async (): Promise<RemoteView> => {
      current = { ...current, enabled: false, state: 'disabled', subjectId: null, shareUrl: null, qrSvg: null, connectedClients: 0, sessions: [] };
      return current;
    }),
    phone: vi.fn(async (): Promise<PhoneView> => phoneView()),
    ...over,
  };
}

function phoneView(over: Partial<PhoneView> = {}): PhoneView {
  return { enabled: false, state: 'off', hostname: null, tunnel: null, error: null, origin: null, devices: [], ...over };
}

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Settings › Remote Control (remoteSettings.ts)', () => {
  it('shows phone access and Prevent Sleep, without the old orqestria.com connection', async () => {
    const client = fakeClient(makeView({ enabled: false }));
    const root = document.body.appendChild(document.createElement('div'));
    await renderRemoteSettings(root, client as unknown as OrqestriaClient);

    expect(root.querySelector('.rm-phone-card')).not.toBeNull();
    expect(root.querySelector<HTMLInputElement>('input[role="switch"][aria-label="Prevent Sleep"]')).not.toBeNull();
    expect(root.querySelector('input[role="switch"][aria-label="Enable Remote Control"]')).toBeNull();
    expect(root.querySelector('.rm-legacy')).toBeNull();
    expect(root.textContent).not.toContain('orqestria.com account');
  });

  it('toggles Prevent Sleep, rolling back on save failure', async () => {
    const saveRemote = vi.fn()
      .mockResolvedValueOnce(makeView({ preventSleep: true }))
      .mockRejectedValueOnce(new ApiError(500, 'internal_error', 'Could not save', null));
    const client = fakeClient(makeView(), { saveRemote });
    const root = document.body.appendChild(document.createElement('div'));
    await renderRemoteSettings(root, client as unknown as OrqestriaClient);

    const sleepSwitch = root.querySelector<HTMLInputElement>('input[role="switch"][aria-label="Prevent Sleep"]')!;
    sleepSwitch.checked = true;
    sleepSwitch.dispatchEvent(new Event('change', { bubbles: true }));
    await tick();
    expect(saveRemote).toHaveBeenCalledWith({ preventSleep: true });
    expect(sleepSwitch.checked).toBe(true);

    sleepSwitch.checked = false;
    sleepSwitch.dispatchEvent(new Event('change', { bubbles: true }));
    await tick();
    expect(saveRemote).toHaveBeenCalledWith({ preventSleep: false });
    expect(sleepSwitch.checked).toBe(true);
    expect(root.querySelector('[role="alert"]')!.textContent).toBe('Could not save');
  });
});
