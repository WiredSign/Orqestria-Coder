import { afterEach, describe, expect, it, vi } from 'vitest';
import { openGitConnectDialog } from '../app/gitConnectDialog';
import { ApiError, type GitHostingAuthSession, type GitHostingRepository, type GitConnectionPreview, type OrqestriaClient } from '../src/client/api';

const tick = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };
const repo: GitHostingRepository = { id: '12', provider: 'github', name: 'project', fullName: 'me/project', url: 'https://github.com/me/project.git', private: true, defaultBranch: null };
const preview: GitConnectionPreview = { provider: 'github', repositoryId: repo.id, repository: repo, branch: 'main', head: 'abc', remoteName: 'orqestria', existingRemote: false, canPush: true, reviewId: 'review-1' };
const session: GitHostingAuthSession = { id: 'auth-1', provider: 'github', status: 'pending', userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device', expiresAt: Date.now() + 60_000 };
function setup(overrides: Partial<OrqestriaClient> = {}) {
  const client = {
    gitHostingProviders: vi.fn(async () => [
      { provider: 'github', configured: true, account: null },
      { provider: 'gitlab', configured: false, account: null },
    ]),
    gitHostingStart: vi.fn(async () => session),
    gitHostingSession: vi.fn(async () => session),
    gitHostingCancel: vi.fn(async () => undefined),
    gitHostingRepositories: vi.fn(async () => ({ repositories: [repo], nextPage: null })),
    gitHostingCreateRepository: vi.fn(async () => repo),
    gitConnectionPreview: vi.fn(async () => preview),
    gitConnectionConnect: vi.fn(async () => ({ remoteName: 'orqestria', branch: 'main', upstream: 'orqestria/main', pushed: true })),
    ...overrides,
  };
  const onConnected = vi.fn();
  const dialog = openGitConnectDialog({ client: client as unknown as OrqestriaClient, projectId: 'p1', onConnected });
  const button = (text: string) => [...dialog.el.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === text)!;
  return { dialog, client, button, onConnected };
}
const signedIn = { gitHostingProviders: vi.fn(async () => [{ provider: 'github' as const, configured: true, account: { login: 'me' } }]) };
afterEach(() => { document.querySelectorAll<HTMLDialogElement>('dialog').forEach((dialog) => dialog.close()); document.body.replaceChildren(); vi.useRealTimers(); });

describe('Git repository connection', () => {
  it('guides Bitbucket browser approval without a device code, then chooses workspace separately', async () => {
    vi.useFakeTimers();
    const t = setup({
      gitHostingProviders: vi.fn(async () => [{ provider: 'bitbucket', configured: true, account: null, authMethods: ['browser', 'token'] }]),
      gitHostingStart: vi.fn(async () => ({ ...session, provider: 'bitbucket', flow: 'browser', userCode: undefined, verificationUri: 'https://bitbucket.org/site/oauth2/authorize?client_id=public&state=opaque' })),
      gitHostingSession: vi.fn(async () => ({ ...session, provider: 'bitbucket', flow: 'browser', status: 'authorized', userCode: undefined })),
      gitHostingWorkspaces: vi.fn(async () => ({ workspaces: [{ id: '{workspace-1}', slug: 'my-team', name: 'My team' }], nextPage: null })),
    } as unknown as Partial<OrqestriaClient>);
    await tick();
    expect(t.button('Bitbucket').querySelector('svg.git-connect__brand')).not.toBeNull();
    t.button('Bitbucket').click(); await tick();
    t.button('Sign in with your browser').click(); await tick();
    expect(t.dialog.el.querySelector('.git-connect__code')).toBeNull();
    expect(t.dialog.el.querySelectorAll('.git-connect__instructions > li')).toHaveLength(2);
    expect(t.dialog.el.querySelector('img')?.getAttribute('src')).toBe('/git-hosting/bitbucket/oauth-approve.jpg');
    expect(t.dialog.el.querySelector('a[href^="https://bitbucket.org/site/oauth2/authorize"]')).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1500);
    expect(t.dialog.el.dataset.step).toBe('workspace');
    expect(t.dialog.el.querySelector('input')).toBeNull();
    expect(t.client.gitHostingRepositories).not.toHaveBeenCalled();
    t.button('My team').click(); await tick();
    expect(t.client.gitHostingRepositories).toHaveBeenCalledWith('bitbucket', undefined, 1, '{workspace-1}');
  });

  it('offers a token guide when browser setup is unavailable and shows at most two tasks per screen', async () => {
    const token = vi.fn(async () => ({ login: 'me' }));
    const t = setup({
      gitHostingProviders: vi.fn(async () => [{ provider: 'bitbucket', configured: false, account: null, authMethods: ['token'] }]),
      gitHostingToken: token,
      gitHostingWorkspaces: vi.fn(async () => ({ workspaces: [], nextPage: null })),
    } as unknown as Partial<OrqestriaClient>);
    await tick();
    expect(t.button('Bitbucket').querySelector('svg.git-connect__brand')).not.toBeNull();
    t.button('Bitbucket').click(); await tick();
    expect(t.button('Use an API token')).toBeDefined();
    t.button('Use an API token').click(); await tick();
    t.button('Connect an existing repository').click(); await tick();
    const visited: string[] = [];
    for (let index = 0; index < 12 && t.dialog.el.dataset.step !== 'token-paste'; index += 1) {
      visited.push(t.dialog.el.dataset.step!);
      const instructions = t.dialog.el.querySelectorAll('.git-connect__instructions > li');
      expect(instructions.length).toBeGreaterThan(0); expect(instructions.length).toBeLessThanOrEqual(2);
      expect(t.dialog.el.querySelector('img')).not.toBeNull();
      expect(t.dialog.el.querySelector('a[href="https://id.atlassian.com/manage-profile/security/api-tokens"]')).not.toBeNull();
      expect(t.dialog.el.querySelector('input[type="password"]')).toBeNull();
      t.button('Continue').click(); await tick();
    }
    expect(visited).toContain('token-scopes');
    expect(t.dialog.el.textContent).not.toContain('admin:repository:bitbucket');
    const password = t.dialog.el.querySelector<HTMLInputElement>('input[type="password"]')!;
    password.value = 'very-secret-token'; password.dispatchEvent(new Event('input'));
    t.button('Validate token').click();
    expect(password.value).toBe('');
    await tick();
    expect(token).toHaveBeenCalledWith('very-secret-token', 'existing');
    expect(t.dialog.el.dataset.step).toBe('workspace');
    expect(t.dialog.el.textContent).toContain('Create or join a Bitbucket workspace');
    expect(t.dialog.el.textContent).not.toContain('very-secret-token');
    expect(t.client.gitHostingStart).not.toHaveBeenCalled();
  });

  it('clears the pasted token when going back, closing, or validation fails', async () => {
    const t = setup({
      gitHostingProviders: vi.fn(async () => [{ provider: 'bitbucket', configured: false, account: null }]),
      gitHostingToken: vi.fn(async () => { throw new Error('secret must not reach the UI'); }),
    } as unknown as Partial<OrqestriaClient>);
    await tick(); t.button('Bitbucket').click(); t.button('Use an API token').click(); t.button('Connect an existing repository').click();
    while (t.dialog.el.dataset.step !== 'token-paste') t.button('Continue').click();
    const input = t.dialog.el.querySelector<HTMLInputElement>('input[type="password"]')!;
    input.value = 'secret'; input.dispatchEvent(new Event('input')); t.button('Back').click();
    expect(input.value).toBe(''); t.button('Continue').click();
    const retry = t.dialog.el.querySelector<HTMLInputElement>('input[type="password"]')!;
    expect(retry.value).toBe(''); retry.value = 'secret'; retry.dispatchEvent(new Event('input'));
    t.button('Validate token').click(); await tick();
    expect(t.dialog.el.querySelector<HTMLInputElement>('input[type="password"]')!.value).toBe('');
    expect(t.dialog.el.textContent).not.toContain('secret must not reach the UI');
    const last = t.dialog.el.querySelector<HTMLInputElement>('input[type="password"]')!;
    last.value = 'secret'; t.dialog.close(); expect(last.value).toBe('');
  });

  it('guides a stored existing-only token through the extra creation permission before creating anything', async () => {
    const token = vi.fn(async () => ({ login: 'me' }));
    const workspace = { id: '{workspace-1}', slug: 'my-team', name: 'My team' };
    const t = setup({
      gitHostingProviders: vi.fn(async () => [{ provider: 'bitbucket', configured: false, account: { login: 'me', authMethod: 'token', tokenPurpose: 'existing' } }]),
      gitHostingToken: token,
      gitHostingWorkspaces: vi.fn(async () => ({ workspaces: [workspace], nextPage: null })),
    } as unknown as Partial<OrqestriaClient>);
    await tick();
    expect(t.button('Bitbucket').querySelector('svg.git-connect__brand')).not.toBeNull();
    t.button('Bitbucket').click(); await tick(); t.button('My team').click(); await tick();
    t.button('Create a private repository').click();
    expect(t.dialog.el.textContent).toContain('one extra permission');
    expect(t.client.gitHostingCreateRepository).not.toHaveBeenCalled();
    t.button('Create a new private repository').click();
    const scopes: string[] = [];
    for (let index = 0; index < 12 && t.dialog.el.dataset.step !== 'token-paste'; index += 1) {
      if (t.dialog.el.dataset.step === 'token-scopes') scopes.push(t.dialog.el.querySelector('.git-connect__instructions')!.textContent!);
      t.button('Continue').click();
    }
    expect(scopes).toHaveLength(3);
    expect(scopes[2]).toContain('admin:repository:bitbucket');
    const input = t.dialog.el.querySelector<HTMLInputElement>('input[type="password"]')!;
    input.value = 'new-token'; input.dispatchEvent(new Event('input')); t.button('Validate token').click(); await tick();
    expect(token).toHaveBeenCalledWith('new-token', 'create');
    t.button('My team').click(); await tick(); t.button('Create a private repository').click();
    expect(t.dialog.el.querySelectorAll('input')).toHaveLength(1);
    const name = t.dialog.el.querySelector<HTMLInputElement>('input')!;
    name.value = 'new-repository'; name.dispatchEvent(new Event('input'));
    t.button('Create private repository').click(); await tick();
    expect(t.client.gitHostingCreateRepository).toHaveBeenCalledWith('bitbucket', 'new-repository', workspace.id);
    expect(t.client.gitConnectionConnect).not.toHaveBeenCalled();
  });

  it('cancels browser authorization when switching to the token guide and rejects an unexpected approval host', async () => {
    const t = setup({
      gitHostingProviders: vi.fn(async () => [{ provider: 'bitbucket', configured: true, account: null }]),
      gitHostingStart: vi.fn(async () => ({ ...session, provider: 'bitbucket', flow: 'browser', verificationUri: 'https://bitbucket.org.attacker.test/authorize' })),
    } as unknown as Partial<OrqestriaClient>);
    await tick(); t.button('Bitbucket').click(); t.button('Sign in with your browser').click(); await tick();
    expect(t.dialog.el.querySelector('a')).toBeNull();
    t.button('Use an API token').click(); await tick();
    expect(t.client.gitHostingCancel).toHaveBeenCalledWith(session.id);
    expect(t.dialog.el.dataset.step).toBe('token-purpose');
  });

  it('keeps workspace pagination separate from repository search and returns to it with Back', async () => {
    const spaces = vi.fn(async (page = 1) => ({ workspaces: [{ id: `{workspace-${page}}`, slug: `team-${page}`, name: `Team ${page}` }], nextPage: page === 1 ? 2 : null }));
    const t = setup({
      gitHostingProviders: vi.fn(async () => [{ provider: 'bitbucket', configured: true, account: { login: 'me', authMethod: 'browser' } }]),
      gitHostingWorkspaces: spaces,
    } as unknown as Partial<OrqestriaClient>);
    await tick();
    expect(t.button('Bitbucket').querySelector('svg.git-connect__brand')).not.toBeNull();
    t.button('Bitbucket').click(); await tick(); t.button('Next page').click(); await tick();
    expect(spaces).toHaveBeenLastCalledWith(2); expect(t.client.gitHostingRepositories).not.toHaveBeenCalled();
    t.button('Team 2').click(); await tick();
    expect(t.client.gitHostingRepositories).toHaveBeenCalledWith('bitbucket', undefined, 1, '{workspace-2}');
    t.button('Back').click(); await tick();
    expect(t.dialog.el.dataset.step).toBe('workspace'); expect(spaces).toHaveBeenLastCalledWith(1);
  });

  it('enlarges a genuine screenshot above the guide and restores focus when it closes', async () => {
    const t = setup({ gitHostingProviders: vi.fn(async () => [{ provider: 'bitbucket', configured: false, account: null }]) } as unknown as Partial<OrqestriaClient>);
    await tick(); t.button('Bitbucket').click(); t.button('Use an API token').click(); t.button('Connect an existing repository').click();
    const open = t.button('View larger screenshot'); open.click();
    const lightbox = document.querySelector<HTMLDialogElement>('dialog.cai-lightbox')!;
    expect(lightbox.querySelector('img')?.getAttribute('src')).toBe('/git-hosting/bitbucket/token-start.jpg');
    lightbox.querySelector<HTMLButtonElement>('button')!.click();
    expect(document.querySelector('dialog.cai-lightbox')).toBeNull();
    expect(document.activeElement).toBe(open);
    expect(t.dialog.el.dataset.step).toBe('token-start');
    open.click(); t.dialog.close(); expect(document.querySelector('dialog.cai-lightbox')).toBeNull();
  });

  it('refreshes the displayed account after browser sign-in and keeps provider reselection coherent', async () => {
    vi.useFakeTimers();
    const providerStates = vi.fn().mockResolvedValueOnce([{ provider: 'bitbucket', configured: true, account: { login: 'old-token-account', authMethod: 'token', tokenPurpose: 'existing' } }])
      .mockResolvedValue([{ provider: 'bitbucket', configured: true, account: { login: 'new-browser-account', authMethod: 'browser' } }]);
    const t = setup({
      gitHostingProviders: providerStates,
      gitHostingStart: vi.fn(async () => ({ ...session, provider: 'bitbucket', flow: 'browser' })),
      gitHostingSession: vi.fn(async () => ({ ...session, provider: 'bitbucket', flow: 'browser', status: 'authorized' })),
      gitHostingWorkspaces: vi.fn(async () => ({ workspaces: [{ id: '{workspace}', slug: 'team', name: 'My team' }], nextPage: null })),
    } as unknown as Partial<OrqestriaClient>);
    await tick();
    expect(t.button('Bitbucket').querySelector('svg.git-connect__brand')).not.toBeNull();
    t.button('Bitbucket').click(); await tick(); t.button('My team').click(); await tick();
    t.button('Sign in again').click(); t.button('Sign in with your browser').click(); await tick();
    await vi.advanceTimersByTimeAsync(1500); t.button('My team').click(); await tick();
    expect(t.dialog.el.textContent).toContain('Signed in as new-browser-account');
    expect(t.dialog.el.textContent).not.toContain('old-token-account');
    t.button('Back').click(); await tick(); t.button('Back').click(); t.button('Back').click();
    t.button('Bitbucket').click(); await tick(); t.button('My team').click(); await tick();
    expect(t.dialog.el.textContent).toContain('Signed in as new-browser-account');
    t.button('Create a private repository').click(); expect(t.dialog.el.dataset.step).toBe('create');
  });

  it('keeps a newly validated token account when returning to the provider chooser', async () => {
    const t = setup({
      gitHostingProviders: vi.fn(async () => [{ provider: 'bitbucket', configured: false, account: null }]),
      gitHostingToken: vi.fn(async () => ({ login: 'new-token-account' })),
      gitHostingWorkspaces: vi.fn(async () => ({ workspaces: [{ id: '{workspace}', slug: 'team', name: 'My team' }], nextPage: null })),
    } as unknown as Partial<OrqestriaClient>);
    await tick(); t.button('Bitbucket').click(); t.button('Use an API token').click(); t.button('Connect an existing repository').click();
    while (t.dialog.el.dataset.step !== 'token-paste') t.button('Continue').click();
    const input = t.dialog.el.querySelector<HTMLInputElement>('input[type="password"]')!;
    input.value = 'test-token'; input.dispatchEvent(new Event('input')); t.button('Validate token').click(); await tick();
    t.button('Back').click(); t.button('Back').click(); t.button('Bitbucket').click(); await tick();
    expect(t.dialog.el.dataset.step).toBe('workspace'); t.button('My team').click(); await tick();
    expect(t.dialog.el.textContent).toContain('Signed in as new-token-account');
    t.button('Create a private repository').click(); expect(t.dialog.el.textContent).toContain('one extra permission');
  });

  it('ignores late account metadata after the person leaves the workspace step', async () => {
    vi.useFakeTimers();
    let resolve!: (value: unknown) => void;
    const t = setup({
      gitHostingProviders: vi.fn().mockResolvedValueOnce([{ provider: 'bitbucket', configured: true, account: null }]).mockImplementationOnce(() => new Promise((done) => { resolve = done; })),
      gitHostingStart: vi.fn(async () => ({ ...session, provider: 'bitbucket', flow: 'browser' })),
      gitHostingSession: vi.fn(async () => ({ ...session, provider: 'bitbucket', flow: 'browser', status: 'authorized' })),
      gitHostingWorkspaces: vi.fn(async () => ({ workspaces: [], nextPage: null })),
    } as unknown as Partial<OrqestriaClient>);
    await tick(); t.button('Bitbucket').click(); t.button('Sign in with your browser').click(); await tick(); await vi.advanceTimersByTimeAsync(1500);
    expect(t.dialog.el.dataset.step).toBe('workspace'); t.button('Back').click();
    resolve([{ provider: 'bitbucket', configured: true, account: { login: 'late-account', authMethod: 'browser' } }]); await tick();
    expect(t.dialog.el.dataset.step).toBe('method');
    expect((t.client as unknown as { gitHostingWorkspaces: ReturnType<typeof vi.fn> }).gitHostingWorkspaces).not.toHaveBeenCalled();
  });
  it('shows one step at a time, verifies browser approval and requires explicit upload', async () => {
    vi.useFakeTimers();
    const t = setup({ gitHostingSession: vi.fn(async () => ({ ...session, status: 'authorized' as const })) });
    await tick();
    expect(t.dialog.el.textContent).toContain('Where do you want to store your project?');
    expect(t.dialog.el.querySelector('input')).toBeNull();
    t.button('GitHub').click(); await tick();
    expect(t.dialog.el.textContent).toContain('ABCD-1234');
    expect(t.dialog.el.querySelector('a')?.getAttribute('href')).toBe(session.verificationUri);
    expect(t.client.gitConnectionConnect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1500);
    expect(t.dialog.el.textContent).toContain('me/project');
    t.dialog.el.querySelector<HTMLButtonElement>('[data-repository-id="12"]')!.click(); await tick();
    expect(t.dialog.el.textContent).toContain('Review your first upload');
    expect(t.dialog.el.textContent).toContain('orqestria');
    expect(t.client.gitConnectionPreview).toHaveBeenCalledWith('p1', 'github', '12');
    expect(t.client.gitConnectionConnect).not.toHaveBeenCalled();
    t.button('Connect and upload').click(); await tick();
    expect(t.client.gitConnectionConnect).toHaveBeenCalledWith('p1', 'review-1');
    expect(t.dialog.el.textContent).toContain('Repository connected');
    expect(t.onConnected).toHaveBeenCalledOnce();
  });

  it('explains unconfigured sign-in without offering token input', async () => {
    const t = setup(); await tick(); t.button('GitLab').click(); await tick();
    expect(t.dialog.el.textContent).toContain('OAuth application');
    expect(t.dialog.el.querySelector('input')).toBeNull();
    expect(t.client.gitHostingStart).not.toHaveBeenCalled();
    t.button('Back').click(); expect(t.button('GitHub')).toBeDefined();
  });

  it('cancels pending authorization when going back or closing, including a late start response', async () => {
    let resolve!: (value: GitHostingAuthSession) => void;
    const t = setup({ gitHostingStart: vi.fn(() => new Promise<GitHostingAuthSession>((done) => { resolve = done; })) });
    await tick(); t.button('GitHub').click(); await tick();
    t.dialog.close(); resolve(session); await tick();
    expect(t.client.gitHostingCancel).toHaveBeenCalledWith('auth-1');
    expect(document.querySelector('dialog')).toBeNull();
    const u = setup(); await tick(); u.button('GitHub').click(); await tick(); u.button('Back').click(); await tick();
    expect(u.client.gitHostingCancel).toHaveBeenCalledWith('auth-1');
    expect(u.button('GitHub')).toBeDefined();
  });

  it('stops polling on expiration and offers a new sign-in request', async () => {
    vi.useFakeTimers();
    const t = setup({ gitHostingSession: vi.fn(async () => ({ ...session, status: 'expired' as const })) });
    await tick(); t.button('GitHub').click(); await tick();
    await vi.advanceTimersByTimeAsync(1500);
    expect(t.dialog.el.textContent).toContain('sign-in request expired');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.client.gitHostingSession).toHaveBeenCalledOnce();
    t.button('Try again').click(); await tick(); expect(t.client.gitHostingStart).toHaveBeenCalledTimes(2);
  });

  it('creates an empty private repository only on explicit request, then reviews upload', async () => {
    const t = setup(signedIn); await tick(); t.button('GitHub').click(); await tick();
    t.button('Create a private repository').click();
    const input = t.dialog.el.querySelector<HTMLInputElement>('input')!;
    input.value = 'new-project'; input.dispatchEvent(new Event('input'));
    expect(t.client.gitHostingCreateRepository).not.toHaveBeenCalled();
    t.button('Create private repository').click(); await tick();
    expect(t.client.gitHostingCreateRepository).toHaveBeenCalledWith('github', 'new-project');
    expect(t.dialog.el.textContent).toContain('Review your first upload');
    expect(t.client.gitConnectionConnect).not.toHaveBeenCalled();
  });

  it('does not blindly retry creation after an uncertain response', async () => {
    const t = setup({ ...signedIn, gitHostingCreateRepository: vi.fn(async () => { throw new Error('Connection lost'); }) });
    await tick(); t.button('GitHub').click(); await tick(); t.button('Create a private repository').click();
    const input = t.dialog.el.querySelector<HTMLInputElement>('input')!;
    input.value = 'new-project'; input.dispatchEvent(new Event('input'));
    t.button('Create private repository').click(); await tick();
    expect(t.dialog.el.textContent).toContain('may already exist');
    expect(t.button('Create private repository').disabled).toBe(true);
    t.button('Check repositories').click(); await tick();
    expect(t.client.gitHostingCreateRepository).toHaveBeenCalledOnce();
    expect(t.client.gitHostingRepositories).toHaveBeenCalledTimes(2);
  });

  it('shows the checked blocker and preserves remote details without enabling upload', async () => {
    const t = setup({ ...signedIn, gitConnectionPreview: vi.fn(async () => ({ ...preview, existingRemote: true, canPush: false, reason: 'Remote contains unrelated commits' })) });
    await tick(); t.button('GitHub').click(); await tick(); t.dialog.el.querySelector<HTMLButtonElement>('[data-repository-id]')!.click(); await tick();
    expect(t.dialog.el.textContent).toContain('existing remote will be reused');
    expect(t.dialog.el.textContent).toContain('Remote contains unrelated commits');
    expect(t.button('Connect and upload').disabled).toBe(true);
  });

  it('requires a fresh review after an uncertain push without automatically repeating it', async () => {
    const t = setup({ ...signedIn, gitConnectionConnect: vi.fn(async () => { throw new ApiError(502, 'unknown', 'Result unknown', null); }) });
    await tick(); t.button('GitHub').click(); await tick(); t.dialog.el.querySelector<HTMLButtonElement>('[data-repository-id]')!.click(); await tick();
    t.button('Connect and upload').click(); await tick();
    expect(t.button('Connect and upload').disabled).toBe(true);
    expect(t.onConnected).not.toHaveBeenCalled();
    t.button('Check connection again').click(); await tick();
    expect(t.client.gitConnectionPreview).toHaveBeenCalledTimes(2);
    expect(t.client.gitConnectionConnect).toHaveBeenCalledOnce();
  });

  it('searches and pages repositories with the active search value', async () => {
    const repositories = vi.fn(async (_provider: unknown, _search?: string, page?: number) => ({ repositories: [repo], nextPage: page === 2 ? null : 2 }));
    const t = setup({ ...signedIn, gitHostingRepositories: repositories });
    await tick(); t.button('GitHub').click(); await tick();
    const search = t.dialog.el.querySelector<HTMLInputElement>('input[type="search"]')!;
    search.value = 'project'; search.dispatchEvent(new Event('input')); t.button('Search').click(); await tick();
    t.button('Next page').click(); await tick();
    expect(repositories).toHaveBeenLastCalledWith('github', 'project', 2);
  });

  it('can authorize again after a stored account loses access', async () => {
    vi.useFakeTimers();
    const repositories = vi.fn().mockRejectedValueOnce(new ApiError(401, 'auth_expired', 'Sign-in expired', null)).mockResolvedValue({ repositories: [repo], nextPage: null });
    const t = setup({ ...signedIn, gitHostingRepositories: repositories, gitHostingSession: vi.fn(async () => ({ ...session, status: 'authorized' as const })) });
    await tick(); t.button('GitHub').click(); await tick();
    expect(t.dialog.el.textContent).toContain('Sign-in expired');
    t.button('Sign in again').click(); await tick();
    expect(t.client.gitHostingStart).toHaveBeenCalledWith('github');
    await vi.advanceTimersByTimeAsync(1500);
    expect(t.dialog.el.querySelector('[data-repository-id="12"]')).not.toBeNull();
    expect(repositories).toHaveBeenCalledTimes(2);
  });

  it('labels dismissal as Close during an approved upload and explains that it continues', async () => {
    let resolve!: (result: { remoteName: string; branch: string; upstream: string; pushed: boolean }) => void;
    const t = setup({ ...signedIn, gitConnectionConnect: vi.fn(() => new Promise<{ remoteName: string; branch: string; upstream: string; pushed: boolean }>((done) => { resolve = done; })) });
    await tick(); t.button('GitHub').click(); await tick(); t.dialog.el.querySelector<HTMLButtonElement>('[data-repository-id]')!.click(); await tick();
    t.button('Connect and upload').click(); await tick();
    expect(t.button('Cancel')).toBeUndefined();
    expect(t.dialog.el.textContent).toContain('Closing this window will not stop it');
    t.button('Close').click();
    resolve({ remoteName: 'orqestria', branch: 'main', upstream: 'orqestria/main', pushed: true }); await tick();
    expect(document.querySelector('dialog.git-connect')).toBeNull();
    expect(t.onConnected).toHaveBeenCalledOnce();
  });
});
