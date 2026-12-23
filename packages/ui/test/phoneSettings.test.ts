import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderPhoneCard } from '../app/phoneSettings';
import type { OrqestriaClient, PhonePairingState, PhoneView } from '../src/client/api';

const tick = () => new Promise((r) => setTimeout(r, 0));
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>';

function view(over: Partial<PhoneView> = {}): PhoneView {
  return { enabled: true, state: 'ready', hostname: 'abcdefgh12345678.remote.apps.orqestria.com', tunnel: 'connected', error: null, origin: 'https://abcdefgh12345678.remote.apps.orqestria.com:8443', devices: [], ...over };
}

function mount(client: Record<string, unknown>, initial: PhoneView) {
  const card = renderPhoneCard(client as unknown as OrqestriaClient, initial);
  document.body.append(card);
  return card;
}

const button = (root: HTMLElement, text: string) =>
  [...root.querySelectorAll('button')].find((b) => b.textContent?.includes(text)) as HTMLButtonElement;

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe('Settings › Phone access (phoneSettings.ts)', () => {
  it('exports only the selected discussion history on an offline host without starting sharing', async () => {
    const teamHistory = vi.fn(async () => ({ projectId: 'lab', entries: [{ name: 'Kim' }] }));
    const setPhoneEnabled = vi.fn();
    const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    try {
      const card = mount({ teamHistory, setPhoneEnabled }, view({ enabled: false, state: 'off', team: false,
        historyProjects: [{ id: 'a', name: 'Books' }, { id: 'lab', name: 'Lab' }] }));
      const select = card.querySelector('select')!;
      expect(select).toBeTruthy();
      select.value = 'lab';
      button(card, 'Export Team history').click();
      await tick();
      expect(teamHistory).toHaveBeenCalledWith('lab');
      expect(download).toHaveBeenCalledOnce();
      expect(setPhoneEnabled).not.toHaveBeenCalled();
    } finally { download.mockRestore(); }
  });

  it('invites a person only to selected projects and never retries a Team invite as an owner pairing', async () => {
    const teamInvite = vi.fn(async () => ({ id: 'member:1', url: 'https://example.test/#pair=abc', qrSvg: SVG, expiresAt: new Date().toISOString() }));
    const createPhonePairing = vi.fn();
    const card = mount({
      workspace: async () => ({ name: 'Owner', actor: 'owner', projects: [{ id: 'p', name: 'Books' }, { id: 'q', name: 'Solar' }], projectId: 'p', entries: [] }),
      teamMembers: async () => [], teamInvite, createPhonePairing,
    }, view({ team: true }));
    await tick();
    const name = card.querySelector<HTMLInputElement>('.team-invite input[type="text"]')!;
    expect(name).toBeTruthy();
    name.value = 'Dana';
    card.querySelectorAll<HTMLInputElement>('.team-invite input[type="checkbox"]')[1]!.click();
    button(card, 'Invite member').click();
    await tick();
    expect(teamInvite).toHaveBeenCalledWith('Dana', ['q']);
    expect(card.textContent).toContain('Dana');
    expect(createPhonePairing).not.toHaveBeenCalled();
  });

  it('turns phone access on from the switch', async () => {
    const setPhoneEnabled = vi.fn(async () => view({ state: 'preparing' }));
    const card = mount({ setPhoneEnabled, phone: vi.fn(async () => view()) }, view({ enabled: false, state: 'off' }));
    const sw = card.querySelector<HTMLInputElement>('input[role="switch"]')!;
    expect(sw.checked).toBe(false);
    sw.checked = true;
    sw.dispatchEvent(new Event('change'));
    await tick();
    expect(setPhoneEnabled).toHaveBeenCalledWith(true);
    expect(card.querySelector('.kb-pill')!.className).toContain('kb-pill--blue');
  });

  it('pairs a phone: QR code, then the compared code, then accept with that code', async () => {
    vi.useFakeTimers();
    let state: PhonePairingState = { state: 'waiting', deviceName: null };
    const decidePhonePairing = vi.fn(async () => view());
    const client = {
      createPhonePairing: vi.fn(async () => ({ id: 'p1', url: 'https://x/#pair=c', qrSvg: SVG, expiresAt: '2026-12-11T10:05:00.000Z' })),
      phonePairing: vi.fn(async () => state),
      decidePhonePairing,
      phone: vi.fn(async () => view()),
    };
    const card = mount(client, view());
    button(card, 'Add a phone').click();
    await vi.advanceTimersByTimeAsync(0);
    expect(card.querySelector('img.rm-phone-qr')).not.toBeNull();

    state = { state: 'claimed', deviceName: 'iPhone', comparisonCode: '123456', info: { platform: 'ios', standalone: false, device: 'iPhone', os: 'iOS 19' } };
    await vi.advanceTimersByTimeAsync(3000);
    expect(card.querySelector('.rm-phone-code')!.textContent).toBe('123 456');
    expect(card.textContent).toContain('iOS 19');

    button(card, 'Accept').click();
    await vi.advanceTimersByTimeAsync(0);
    expect(decidePhonePairing).toHaveBeenCalledWith('p1', { accept: true, name: 'iPhone', comparisonCode: '123456' });
    expect(card.textContent).toContain('Finish on your phone');
  });

  it('offers the pairing link beside the QR code, to pair another computer', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const client = {
      createPhonePairing: vi.fn(async () => ({ id: 'p1', url: 'https://host.example/#pair=c0de', qrSvg: SVG, expiresAt: '2026-12-11T10:05:00.000Z' })),
      phonePairing: vi.fn(async () => ({ state: 'waiting', deviceName: null })),
      phone: vi.fn(async () => view()),
    };
    const card = mount(client, view());
    button(card, 'Add a phone').click();
    await tick();
    const link = card.querySelector<HTMLInputElement>('input.rm-phone-link')!;
    expect(link.value).toBe('https://host.example/#pair=c0de');
    expect(link.readOnly).toBe(true);
    button(card, 'Copy link').click();
    await tick();
    expect(writeText).toHaveBeenCalledWith('https://host.example/#pair=c0de');
  });

  it('says what the encryption protects', () => {
    const card = mount({ phone: vi.fn() }, view());
    expect(card.querySelector('.rm-e2ee-note')!.textContent).toContain('orqestria.com only passes the encrypted traffic on');
  });

  it('lists paired phones and removes one', async () => {
    const removePhone = vi.fn(async () => view());
    const card = mount({ removePhone, phone: vi.fn(async () => view()) }, view({ devices: [{ id: 'd1', name: 'Pixel', createdAt: '2026-12-10T10:00:00.000Z', lastUsedAt: null }] }));
    expect(card.textContent).toContain('Pixel');
    button(card, 'Remove').click();
    await tick();
    expect(removePhone).toHaveBeenCalledWith('d1');
    expect(card.textContent).toContain('No phone is paired yet');
  });

  it('names the plan phone access needs, offers the plans, and tries again once one is active', async () => {
    const setPhoneEnabled = vi.fn(async () => view());
    const openPlans = vi.fn((after?: () => void) => after?.());
    const card = renderPhoneCard({ phone: vi.fn(), setPhoneEnabled } as unknown as OrqestriaClient, view({ state: 'error', error: 'licence_ineligible' }), openPlans);
    document.body.append(card);
    expect(card.querySelector('.kb-pill')!.textContent).toBe('Needs Remote or Team');
    expect(card.textContent).toContain('$12');
    // Waiting does not help here, so nothing promises another try.
    expect(card.textContent).not.toContain('15 minutes');
    expect(button(card, 'Add a phone')).toBeUndefined();
    expect(card.textContent).not.toContain('No phone is paired yet');
    button(card, 'See plans').click();
    await tick();
    expect(openPlans).toHaveBeenCalledOnce();
    expect(setPhoneEnabled).toHaveBeenCalledWith(true);
    expect(card.querySelector('.kb-pill')!.textContent).toBe('Ready');
  });
});
