import { afterEach, describe, expect, it, vi } from 'vitest';
import { m } from '@orqestria/i18n';
import { mountRemoteApp } from '../src/app.ts';
import { DirectClientError } from '../src/directClient.ts';
import type { RemoteAppEntry, RemoteClientLike } from '../src/host.ts';

const tick = () => new Promise((r) => setTimeout(r, 0));

const entry: RemoteAppEntry = { id: 'a1', projectId: 'p1', projectName: 'Shop', workItemId: 'w1', state: 'running', label: 'Shop preview' };

function client(extra: Partial<RemoteClientLike> = {}): RemoteClientLike {
  return {
    fingerprint: '',
    projects: vi.fn(async () => [{ id: 'p1', name: 'Shop', defaultBranch: 'main', status: 'active' }]),
    conversations: vi.fn(async () => []),
    conversation: vi.fn(async () => ({ messages: [], tasks: [] })),
    sendChatMessage: vi.fn(async () => ({})),
    answerChatTask: vi.fn(async () => ({})),
    unblockChatTask: vi.fn(async () => ({})),
    approvals: vi.fn(async () => []),
    decideApproval: vi.fn(async () => ({})),
    board: vi.fn(async () => ({ lastEventId: 0, cards: [] })),
    gitChanges: vi.fn(async () => []),
    gitChangesDiff: vi.fn(async () => ({})),
    subscribeProjectEvents: vi.fn(() => () => undefined),
    close: vi.fn(),
    ...extra,
  } as RemoteClientLike;
}

afterEach(() => {
  document.body.innerHTML = '';
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('mountRemoteApp with a ready client', () => {
  it('skips the adapter, relay and key steps and shows no relay fingerprint', async () => {
    const root = document.createElement('div');
    const c = client();
    const handle = await mountRemoteApp(root, { client: c, deviceName: 'Orqestria', platform: 'phone' });
    expect(c.projects).toHaveBeenCalledTimes(1);
    expect(root.querySelector('.rui-shell')?.getAttribute('data-platform')).toBe('phone');
    expect(root.querySelector('.rui-e2ee-pill')).toBeNull();
    // The phone's floating bar: four areas around the main button; no apps and no extra content, so More offers Changes only.
    expect([...root.querySelectorAll('.rui-m-bar [data-tab]')].map((b) => b.getAttribute('data-tab'))).toEqual(['hub', 'inbox', 'board']);
    expect(root.querySelector('.rui-m-bar .rui-m-main')).toBeTruthy();
    expect([...root.querySelectorAll('[data-sheet="more"] [data-tab]')].map((b) => b.getAttribute('data-tab'))).toEqual(['changes']);
    handle.destroy();
    expect(c.close).toHaveBeenCalled();
  });

  it('lists the running apps and opens one in a new window', async () => {
    const root = document.createElement('div');
    const openApp = vi.fn(async () => 'https://x.remote.apps.orqestria.com/?t=1');
    const c = client({ apps: vi.fn(async () => [entry]), openApp });
    const popup = { opener: {}, location: { href: '' }, close: vi.fn() };
    const open = vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
    await mountRemoteApp(root, { client: c, deviceName: 'Orqestria', platform: 'phone' });

    (root.querySelector('[data-tab="more"]') as HTMLButtonElement).click();
    await tick();
    expect(root.textContent).toContain('Shop preview');
    (root.querySelector('[data-app="a1"]') as HTMLButtonElement).click();
    await tick();
    expect(open).toHaveBeenCalledWith('', '_blank');
    expect(openApp).toHaveBeenCalledWith('a1');
    expect(popup.location.href).toBe('https://x.remote.apps.orqestria.com/?t=1');
    expect(popup.opener).toBeNull();
  });

  it('says so when no app is running, and when an app cannot be opened', async () => {
    const root = document.createElement('div');
    const apps = vi.fn(async () => [] as RemoteAppEntry[]);
    const openApp = vi.fn(async () => { throw new DirectClientError('http_404', 'gone', 404); });
    const c = client({ apps, openApp });
    const popup = { opener: {}, location: { href: '' }, close: vi.fn() };
    vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
    await mountRemoteApp(root, { client: c, deviceName: 'Orqestria', platform: 'phone' });
    (root.querySelector('[data-tab="more"]') as HTMLButtonElement).click();
    await tick();
    expect(root.textContent).toContain(m.phone_apps_empty());

    apps.mockResolvedValue([entry]);
    (root.querySelector('[data-tab="hub"]') as HTMLButtonElement).click();
    await tick();
    (root.querySelector('[data-tab="more"]') as HTMLButtonElement).click();
    await tick();
    (root.querySelector('[data-app="a1"]') as HTMLButtonElement).click();
    await tick();
    expect(root.textContent).toContain(m.phone_apps_open_failed());
    expect(popup.close).toHaveBeenCalled();
  });

  it('shows the friendly unreachable state when the computer cannot be reached', async () => {
    const root = document.createElement('div');
    const c = client({ projects: vi.fn(async () => { throw new DirectClientError('unreachable', 'x'); }) });
    await mountRemoteApp(root, { client: c, deviceName: 'Orqestria', platform: 'phone' });
    expect(root.textContent).toContain(m.phone_unreachable());
    expect(root.querySelector('.rui-btn--primary')?.textContent).toBe(m.remote_ui_reconnect());
  });

  it('puts the chosen action in the middle of the bar: Projects by default, New chat when picked', async () => {
    const root = document.createElement('div');
    document.body.append(root);
    const c = client({
      projects: vi.fn(async () => [
        { id: 'p1', name: 'Shop', defaultBranch: 'main', status: 'active' },
        { id: 'p2', name: 'Kitty mobile app', defaultBranch: 'main', status: 'active' },
      ]),
    });
    await mountRemoteApp(root, { client: c, deviceName: 'Orqestria', platform: 'phone' });
    const main = () => root.querySelector('.rui-m-main') as HTMLButtonElement;
    expect(main().getAttribute('aria-label')).toBe(m.shell_nav_projects());
    expect(root.querySelector('.rui-m-head')?.textContent).toContain('Shop');

    // Projects: a sheet of the projects, the current one checked; picking one switches to it.
    main().click();
    const projects = root.querySelector('[data-sheet="projects"]') as HTMLElement;
    expect(projects.hidden).toBe(false);
    expect(projects.querySelector('[aria-current="true"]')?.textContent).toContain('Shop');
    (projects.querySelector('[data-project="p2"]') as HTMLElement).click();
    await tick();
    expect(c.conversations).toHaveBeenLastCalledWith('p2');
    expect(root.querySelector('.rui-m-head')?.textContent).toContain('Kitty mobile app');

    // The small arrow opens the action menu; New chat becomes the button and starts at once.
    (root.querySelector('.rui-m-main-pick') as HTMLButtonElement).click();
    const actions = root.querySelector('[data-sheet="actions"]') as HTMLElement;
    expect(actions.hidden).toBe(false);
    expect(actions.querySelector('[aria-checked="true"]')?.textContent).toContain(m.shell_nav_projects());
    (actions.querySelector('[data-action="chat"]') as HTMLElement).click();
    await tick();
    expect(main().getAttribute('aria-label')).toBe(m.hub_history_new_chat());
    expect(root.querySelector('.rui-m-bar [aria-current="page"]')?.getAttribute('data-tab')).toBe('hub');
    expect(document.activeElement?.tagName).toBe('TEXTAREA');
    expect(localStorage.getItem('orqestria.phone.mainAction')).toBe('chat');
  });

  it('shows the phone chat in the Legal look: avatar on replies, a welcome when empty, a round send button that wakes with text', async () => {
    const root = document.createElement('div');
    document.body.append(root);
    const conversation = vi.fn(async () => ({ messages: [{ role: 'user', content: 'Build a sign-in page' }, { role: 'assistant', content: 'On it.' }], tasks: [] }));
    const c = client({ conversations: vi.fn(async () => [{ id: 'c1', title: 'Sign-in page' }]), conversation });
    await mountRemoteApp(root, { client: c, deviceName: 'Orqestria', platform: 'phone' });

    // A new chat: the welcome, not an empty box.
    (root.querySelector('.rui-conv-strip .rui-chip') as HTMLButtonElement).click();
    expect(root.querySelector('.rui-chat-empty')?.textContent).toContain(m.phone_chat_empty_title());
    const send = root.querySelector('.rui-send') as HTMLButtonElement;
    expect(send.getAttribute('aria-label')).toBe(m.remote_ui_send());
    expect(send.classList.contains('is-active')).toBe(false);
    const input = root.querySelector('.rui-composer textarea') as HTMLTextAreaElement;
    input.value = 'Hello';
    input.dispatchEvent(new Event('input'));
    expect(send.classList.contains('is-active')).toBe(true);

    // An open conversation: the reply carries the mark, the person's message does not.
    (root.querySelector('[data-conversation="c1"]') as HTMLButtonElement).click();
    await tick();
    expect(root.querySelector('.rui-chat-empty')).toBeNull();
    expect(root.querySelector('.rui-msg-row--assistant .rui-msg-row__avatar')).toBeTruthy();
    expect(root.querySelector('.rui-msg-row--user .rui-msg-row__avatar')).toBeNull();
    expect(root.querySelector('.rui-msg-row--assistant .rui-msg')?.textContent).toBe('On it.');
  });

  it('the board is columns by what needs a person: it opens where you are needed, and a card opens its task page', async () => {
    const root = document.createElement('div');
    document.body.append(root);
    const card = (id: string, state: string, extra: Record<string, unknown> = {}) => ({ id, title: `Task ${id}`, state, priority: 'medium', lead: null, commentCount: 0, progress: null, pendingApprovalId: null, reviewPending: false, ...extra });
    const c = client({
      board: vi.fn(async () => ({ lastEventId: 0, cards: [
        card('w-run', 'running', { priority: 'urgent', lead: { id: 'a', name: 'Bea' }, progress: { done: 3, total: 5 }, commentCount: 4 }),
        card('w-block', 'blocked'),
        card('w-appr', 'waiting_approval', { pendingApprovalId: 'ap1' }),
        card('w-back', 'backlog'),
        card('w-ready', 'ready'),
        card('w-done', 'done'),
        card('w-cancel', 'cancelled'),
      ] })),
    });
    const open = vi.fn();
    await mountRemoteApp(root, { client: c, deviceName: 'Orqestria', platform: 'phone', desktopMenu: { load: async () => [], open } });
    (root.querySelector('.rui-m-bar [data-tab="board"]') as HTMLButtonElement).click();
    await tick(); await tick();

    const tabs = [...root.querySelectorAll<HTMLButtonElement>('.rui-board__tabs [data-col]')];
    expect(tabs.map((t) => t.dataset.col)).toEqual(['attention', 'running', 'next', 'done']);
    expect(tabs.map((t) => t.querySelector('.rui-board__count')?.textContent)).toEqual(['2', '1', '2', '1']);
    expect(tabs[0]!.getAttribute('aria-selected')).toBe('true');
    expect(root.textContent).not.toContain('Task w-cancel');
    const attention = root.querySelector('[data-column="attention"]')!;
    expect(attention.textContent).toContain(m.board_state_blocked());
    expect(attention.textContent).toContain(m.board_state_waiting_approval());

    const running = root.querySelector('[data-column="running"] [data-card="w-run"]') as HTMLElement;
    expect(running.textContent).toContain('3/5');
    expect(running.textContent).toContain('Bea');
    expect(running.textContent).toContain(m.board_priority_urgent());
    running.click();
    expect(open).toHaveBeenCalledWith('/board/item/w-run', 'p1');

    tabs[1]!.click();
    expect(root.querySelector('.rui-board__tabs [data-col="running"]')!.getAttribute('aria-selected')).toBe('true');
  });

  it('with nothing waiting on a person the board opens on the running work', async () => {
    const root = document.createElement('div');
    document.body.append(root);
    const c = client({ board: vi.fn(async () => ({ lastEventId: 0, cards: [{ id: 'w1', title: 'One', state: 'running' }, { id: 'w2', title: 'Two', state: 'backlog' }] })) });
    await mountRemoteApp(root, { client: c, deviceName: 'Orqestria', platform: 'phone' });
    (root.querySelector('.rui-m-bar [data-tab="board"]') as HTMLButtonElement).click();
    await tick(); await tick();
    expect(root.querySelector('.rui-board__tabs [data-col="attention"]')).toBeNull();
    expect(root.querySelector('.rui-board__tabs [aria-selected="true"]')?.getAttribute('data-col')).toBe('running');
  });
  it('shows what an agent browser shows, to look at only: a pill that opens the live picture', async () => {
    const root = document.createElement('div');
    document.body.append(root);
    const session = { id: 's1', agentName: 'Mira', title: 'Opening hours check' };
    const browserPreview = vi.fn(async () => ({ image: 'AAAA' }));
    const c = client({ browserSessions: vi.fn(async () => [session]), browserPreview });
    const handle = await mountRemoteApp(root, { client: c, deviceName: 'Orqestria', platform: 'phone' });
    await tick(); await tick();
    const pill = root.querySelector<HTMLButtonElement>('.rui-m-browser__pill')!;
    expect(pill.hidden).toBe(false);
    expect(browserPreview).not.toHaveBeenCalled();
    pill.click();
    await tick(); await tick();
    const img = root.querySelector<HTMLImageElement>('.rui-m-browser__image')!;
    expect(img.getAttribute('src')).toBe('data:image/png;base64,AAAA');
    expect(root.querySelector('.rui-m-browser')!.textContent).toContain('Mira');
    // Look only: nothing on the card brings the window forward or sends input to the computer.
    expect(root.querySelector('.rui-m-browser [data-open]')).toBeNull();
    // A redraw keeps the card.
    (root.querySelector('.rui-m-bar [data-tab="inbox"]') as HTMLButtonElement).click();
    await tick();
    expect(root.querySelector('.rui-m-browser__image')).toBeTruthy();
    handle.destroy();
  });

  it('opens the picture over the whole screen and closes it again', async () => {
    const root = document.createElement('div');
    document.body.append(root);
    const c = client({ browserSessions: vi.fn(async () => [{ id: 's1', agentName: 'Mira', title: 'Check' }]), browserPreview: vi.fn(async () => ({ image: 'CCCC' })) });
    await mountRemoteApp(root, { client: c, deviceName: 'Orqestria', platform: 'phone' });
    await tick(); await tick();
    root.querySelector<HTMLButtonElement>('.rui-m-browser__pill')!.click();
    await tick(); await tick();
    root.querySelector<HTMLButtonElement>('.rui-m-browser__expand')!.click();
    const full = root.querySelector<HTMLElement>('.rui-m-browser__full')!;
    expect(full.hidden).toBe(false);
    expect(full.querySelector('img')!.getAttribute('src')).toBe('data:image/png;base64,CCCC');
    full.querySelector<HTMLButtonElement>('button')!.click();
    expect(full.hidden).toBe(true);
  });

  it('names an app the agent opened as an app, not a browser', async () => {
    const root = document.createElement('div');
    const c = client({ browserSessions: vi.fn(async () => [{ id: 'app:s1', kind: 'app' as const, agentName: 'Mira', title: 'Tide app' }]), browserPreview: vi.fn(async () => ({ image: 'BBBB' })) });
    await mountRemoteApp(root, { client: c, deviceName: 'Orqestria', platform: 'phone' });
    await tick(); await tick();
    expect(root.querySelector('.rui-m-browser__pill')!.textContent).toContain(m.shell_app_preview_title());
  });

  it('says the app is starting while the browser has no page yet', async () => {
    const root = document.createElement('div');
    const c = client({ browserSessions: vi.fn(async () => [{ id: 's1', agentName: 'Mira', title: 'Check' }]), browserPreview: vi.fn(async () => ({ image: '', loading: true, starting: true })) });
    const handle = await mountRemoteApp(root, { client: c, deviceName: 'Orqestria', platform: 'phone' });
    await tick(); await tick();
    root.querySelector<HTMLButtonElement>('.rui-m-browser__pill')!.click();
    await tick(); await tick();
    expect(root.querySelector('.rui-m-browser__note')!.textContent).toBe(m.shell_browser_preview_starting());
    handle.destroy();
  });

  it('shows no browser card while no agent uses a browser', async () => {
    const root = document.createElement('div');
    const c = client({ browserSessions: vi.fn(async () => []), browserPreview: vi.fn() });
    await mountRemoteApp(root, { client: c, deviceName: 'Orqestria', platform: 'phone' });
    await tick(); await tick();
    expect(root.querySelector<HTMLElement>('.rui-m-browser')!.hidden).toBe(true);
  });
});
