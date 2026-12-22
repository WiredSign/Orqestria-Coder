/**
 * The "Add MCP server" tile and its dialog (app/mcpInstall.ts): fill from the registry or a README,
 * the form, the preview of the exact commands (secrets masked) and the install with a line per CLI.
 * Then the Details rows of what Orqestria installed (Remove) and the Tools dialog of a server's tool
 * policy. The client is a fake: nothing reaches the network and no CLI runs.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openAddDialog, openToolsDialog, registrySearchWord, renderAddTile, installedCount } from '../app/mcpInstall';
import { renderIntegrationsPage } from '../app/integrations';
import {
  ApiError, MCP_SECRET_PLACEHOLDER,
  type McpInstall, type McpInstallInput, type McpInstallResult, type McpListedTool, type McpLoadToolsError, type McpPreview, type McpRegistryHit,
  type McpRegistrySearch, type McpReadmeFill, type McpServerRow, type McpServerSpec, type McpSnapshot, type McpSpecProblem, type McpToolMode, type McpPresetView,
  type McpToolPolicy, type McpToolPolicyView, type OrqestriaClient, type ProviderId,
} from '../src/client/api';

const CODEX_HEADERS = 'Codex cannot set these headers from its command line';
const SECRET = 'sk-live-123456';

/** What the runtime's preview answers, in short: a few problems, Codex refusing headers, and a command line from the (masked) spec it got. */
function fakePreview(spec: McpServerSpec, providers: ProviderId[]): McpPreview {
  const problems: McpSpecProblem[] = [];
  if (!/^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/.test(spec.name)) problems.push('name');
  if (spec.kind === 'remote' && !spec.url) problems.push('missing_url');
  if (spec.kind === 'local' && !spec.command) problems.push('missing_command');
  const headers = (spec.headers ?? []).filter((header) => header.value !== '');
  const env = (spec.env ?? []).filter((variable) => variable.value !== '');
  const line = (provider: ProviderId) => [
    provider, 'mcp add', spec.name, spec.kind === 'remote' ? spec.url : spec.command,
    ...(spec.args ?? []).map((arg) => arg.value),
    ...headers.map((header) => `-H "${header.name}: ${header.value}"`),
    ...env.map((variable) => `-e ${variable.name}=${variable.value}`),
  ].join(' ');
  return {
    problems,
    commands: providers.map((provider) => provider === 'codex' && spec.kind === 'remote' && headers.length
      ? { provider, command: null, support: { ok: false, reason: 'codex_headers', message: CODEX_HEADERS } }
      : { provider, command: problems.length ? null : line(provider), support: { ok: true } }),
  };
}

const installedAll = async (_projectId: string, input: McpInstallInput): Promise<McpInstallResult[]> => input.providers.map((provider) => ({ provider, outcome: 'installed' }));

function fakeClient(over: Record<string, unknown> = {}) {
  return {
    mcpPresets: vi.fn(async (): Promise<McpPresetView> => ({
      projectPath: '/projects/My Game', unity: { version: '6000.3.1f1', pipeline: true, cli: true, status: 'available' },
      presets: [
        { id: 'unity', name: 'Unity', docsUrl: 'https://docs.unity.com/en-us/unity-cli', providers: ['claude-code', 'codex', 'antigravity'],
          spec: { name: 'unity-project1', kind: 'local', command: 'unity', args: [{ value: 'mcp' }, { value: '--project-path' }, { value: '/projects/My Game' }], claudeScope: 'local' } },
        { id: 'figma', name: 'Figma', docsUrl: 'https://developers.figma.com/docs/figma-mcp-server/', providers: ['claude-code', 'codex'],
          spec: { name: 'figma', kind: 'remote', url: 'https://mcp.figma.com/mcp', claudeScope: 'local' } },
        { id: 'blender', name: 'MCP for Blender', docsUrl: 'https://github.com/ahujasid/mcp-for-blender', providers: ['claude-code', 'codex', 'antigravity'],
          spec: { name: 'blender', kind: 'local', command: 'uvx', args: [{ value: 'mcp-for-blender==2.2.6' }], claudeScope: 'local' } },
        { id: 'github', name: 'GitHub', docsUrl: 'https://github.com/github/github-mcp-server/releases/tag/v2.0.3', providers: ['claude-code', 'codex', 'antigravity'],
          spec: { name: 'github', kind: 'local', command: 'github-mcp-server', args: [{ value: 'stdio' }], claudeScope: 'local' } },
        { id: 'supabase', name: 'Supabase', docsUrl: 'https://supabase.com/docs/guides/ai-tools/mcp', providers: ['claude-code', 'codex'], spec: null },
      ],
    })),
    searchMcpRegistry: vi.fn(async (): Promise<McpRegistrySearch> => ({ hits: [] })),
    readmeFillMcp: vi.fn(async (): Promise<McpReadmeFill> => ({ error: 'unreadable' })),
    previewMcpInstall: vi.fn(async (spec: McpServerSpec, providers: ProviderId[]) => fakePreview(spec, providers)),
    installMcp: vi.fn(installedAll),
    prepareSupabaseMcp: vi.fn(async (): Promise<McpServerSpec> => ({ name: 'supabase-abcdefghijklmnopqrst', kind: 'remote', url: 'https://mcp.supabase.com/mcp?project_ref=abcdefghijklmnopqrst&read_only=true&features=database%2Cdebugging%2Cdocs', claudeScope: 'local' })),
    ...over,
  };
}
type FakeClient = ReturnType<typeof fakeClient>;

const ALL: ProviderId[] = ['claude-code', 'codex', 'antigravity'];

const snapOf = (provider: ProviderId, cli: McpSnapshot['cli'] = 'ok'): McpSnapshot => ({ provider, cli, checkedAt: new Date().toISOString(), servers: [], error: null });
/** A runtime for the Integrations page: the cards (Sentry, the CLIs, the installs) and the Details page. */
function pageClient(over: Record<string, unknown> = {}) {
  return {
    ...fakeClient(),
    sentry: vi.fn(async () => ({ integration: null, issues: [] })),
    mcp: vi.fn(async () => ({ snapshots: { 'claude-code': snapOf('claude-code'), codex: snapOf('codex'), antigravity: snapOf('antigravity', 'not_signed_in') }, assignments: [] })),
    team: async () => [],
    mcpInstalls: async (): Promise<McpInstall[]> => [],
    ...over,
  };
}
/** The page in the document, so focus can be checked. */
async function page(client: ReturnType<typeof pageClient>, integration?: string): Promise<HTMLElement> {
  const root = document.body.appendChild(document.createElement('div'));
  await renderIntegrationsPage(root, { client: client as unknown as OrqestriaClient, projectId: 'p1', openWorkItem: () => undefined, ...(integration ? { integration } : {}) });
  return root;
}
/** Fills a remote server that every fake answers well for. */
async function fillValid(): Promise<void> {
  type(field('name'), 'context7');
  type(field('url'), 'https://mcp.context7.com/mcp');
  await settle();
}

const context7: McpRegistryHit = {
  id: 'io.github.upstash/context7',
  name: 'context7',
  description: 'Up-to-date code docs for any library',
  options: [
    { kind: 'remote', spec: { name: 'context7', description: 'Up-to-date code docs for any library', kind: 'remote', url: 'https://mcp.context7.com/mcp', headers: [{ name: 'CONTEXT7_API_KEY', value: '' }] } },
    { kind: 'npm', spec: { name: 'context7', description: 'Up-to-date code docs for any library', kind: 'local', command: 'npx', args: [{ value: '-y' }, { value: '@upstash/context7-mcp@1.0.0' }], env: [{ name: 'CONTEXT7_API_KEY', value: '' }] } },
  ],
};
const other: McpRegistryHit = {
  id: 'io.github.acme/docs',
  name: 'docs',
  description: 'Acme docs',
  options: [{ kind: 'pypi', spec: { name: 'docs', kind: 'local', command: 'uvx', args: [{ value: 'acme-docs==2.0' }] } }],
};

const dialog = () => document.querySelector<HTMLDialogElement>('dialog.int-mcpi');
const within = () => dialog()!;
const button = (text: string, root: ParentNode = within()) => [...root.querySelectorAll('button')].find((b) => b.textContent?.trim() === text) as HTMLButtonElement | undefined;
const field = (name: string) => within().querySelector<HTMLInputElement>(`[data-field="${name}"]`)!;
const rows = (list: string) => [...within().querySelectorAll<HTMLElement>(`[data-rows="${list}"] .int-mcpi__row`)];
const cli = (provider: ProviderId) => within().querySelector<HTMLInputElement>(`input.int-mcpi__cli[value="${provider}"]`)!;
const cliLabel = (provider: ProviderId) => cli(provider).closest('label')!;
const lines = () => [...within().querySelectorAll('.int-mcpi__line')].map((line) => line.textContent ?? '');
const problem = (name: string) => within().querySelector(`.int-mcpi__problem[data-for="${name}"]`)?.textContent ?? '';
const status = () => within().querySelector('.int-mcpi__status')!.textContent ?? '';
const install = () => button('Install')!;

function type(input: HTMLInputElement, value: string): void {
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}
function choose(input: HTMLInputElement, checked = true): void {
  input.checked = checked;
  input.dispatchEvent(new Event('change', { bubbles: true }));
}
const kind = (value: 'remote' | 'local') => choose(within().querySelector<HTMLInputElement>(`input.int-mcpi__kind[value="${value}"]`)!);

/** The preview waits ~250 ms after the last input; this lets it run and answer. */
const settle = async () => {
  await vi.advanceTimersByTimeAsync(300);
};

function open(client: FakeClient, over: Partial<Parameters<typeof openAddDialog>[0]> = {}) {
  const onDone = vi.fn();
  openAddDialog({ client: client as unknown as OrqestriaClient, projectId: 'p1', providersOk: ALL, onDone, ...over });
  return { onDone };
}

/** A remote server with one filled header (the secret) and one left unset. */
async function fillRemote(): Promise<void> {
  type(field('name'), 'context7');
  type(field('url'), 'https://mcp.context7.com/mcp');
  button('+ Add header')!.click();
  button('+ Add header')!.click();
  const [first, second] = rows('headers');
  type(first!.querySelector<HTMLInputElement>('.int-mcpi__row-name')!, 'Authorization');
  type(first!.querySelector<HTMLInputElement>('.int-mcpi__row-value')!, SECRET);
  type(second!.querySelector<HTMLInputElement>('.int-mcpi__row-name')!, 'X-Team');
  await settle();
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe('curated MCP setup', () => {
  it('opens the requested Supabase preset but only prepares a connection after a project is entered', async () => {
    const client = fakeClient();
    open(client, { initialPreset: 'supabase' }); await settle();
    expect(within().querySelector<HTMLSelectElement>('.int-mcpi__preset-select')!.value).toBe('supabase');
    expect(install().disabled).toBe(true);
    expect(client.prepareSupabaseMcp).not.toHaveBeenCalled();
    type(within().querySelector<HTMLInputElement>('.int-mcpi__supabase-ref')!, 'abcdefghijklmnopqrst');
    within().querySelector<HTMLButtonElement>('.int-mcpi__supabase-prepare')!.click(); await settle();
    expect(field('url').value).toBe('https://mcp.supabase.com/mcp?project_ref=abcdefghijklmnopqrst&read_only=true&features=database%2Cdebugging%2Cdocs');
    expect(install().disabled).toBe(false);
    expect(cli('antigravity').disabled).toBe(true);
    expect(client.installMcp).not.toHaveBeenCalled();
    type(within().querySelector<HTMLInputElement>('.int-mcpi__supabase-ref')!, 'anotherprojectabcdef');
    await settle();
    expect(install().disabled).toBe(true);
  });

  it('ignores a Supabase preparation that finishes after the project reference changes', async () => {
    const client = fakeClient();
    const answer = await client.prepareSupabaseMcp();
    let finish!: (spec: McpServerSpec) => void;
    client.prepareSupabaseMcp.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    open(client, { initialPreset: 'supabase' }); await settle();
    expect(within().querySelector<HTMLSelectElement>('.int-mcpi__preset-select')!.value).toBe('supabase');
    const ref = within().querySelector<HTMLInputElement>('.int-mcpi__supabase-ref')!;
    type(ref, 'abcdefghijklmnopqrst');
    within().querySelector<HTMLButtonElement>('.int-mcpi__supabase-prepare')!.click(); await settle();
    type(ref, 'anotherprojectabcdef');
    finish(answer); await settle();
    expect(install().disabled).toBe(true);
    expect(field('url').value).toBe('');
  });

  it('blocks an earlier Supabase recipe when preparing it again fails', async () => {
    const client = fakeClient();
    open(client, { initialPreset: 'supabase' }); await settle();
    type(within().querySelector<HTMLInputElement>('.int-mcpi__supabase-ref')!, 'abcdefghijklmnopqrst');
    const prepare = within().querySelector<HTMLButtonElement>('.int-mcpi__supabase-prepare')!;
    prepare.click(); await settle();
    expect(install().disabled).toBe(false);
    client.prepareSupabaseMcp.mockRejectedValueOnce(new Error('offline'));
    prepare.click(); await settle();
    expect(install().disabled).toBe(true);
    expect(within().querySelector('[role="alert"]')!.textContent).not.toBe('');
  });

  it('explains a missing GitHub executable, then prepares stdio after rechecking without copying Git credentials', async () => {
    const client = fakeClient();
    const ready = await client.mcpPresets();
    client.mcpPresets.mockResolvedValueOnce({ ...ready, presets: ready.presets.map(p => p.id === 'github' ? { ...p, spec: null } : p) });
    open(client); await settle();
    const select = within().querySelector<HTMLSelectElement>('.int-mcpi__preset-select')!;
    select.value = 'github'; select.dispatchEvent(new Event('change')); await settle();
    expect(within().textContent).toContain('github-mcp-server was not found');
    expect(install().disabled).toBe(true);
    button('Check requirements again')!.click(); await settle();
    expect(field('command').value).toBe('github-mcp-server');
    expect(rows('args').map(row => row.querySelector<HTMLInputElement>('input')!.value)).toEqual(['stdio']);
    expect(within().textContent).toContain('separate from Orqestria’s repository connection');
    expect(install().disabled).toBe(false);
    expect(client.installMcp).not.toHaveBeenCalled();
    install().click(); await settle();
    expect(client.installMcp).toHaveBeenCalledWith('p1', expect.objectContaining({
      providers: ALL,
      spec: expect.objectContaining({ name: 'github', kind: 'local', command: 'github-mcp-server', args: [{ value: 'stdio' }], claudeScope: 'local' }),
    }));
    const installed = client.installMcp.mock.calls[0]![1].spec;
    expect(installed.env ?? []).toEqual([]);
    expect(installed.headers ?? []).toEqual([]);
  });

  it('keeps missing Unity prerequisites blocked and fills the form after a successful recheck', async () => {
    const client = fakeClient();
    const ready = await client.mcpPresets();
    client.mcpPresets.mockResolvedValueOnce({ ...ready, unity: { ...ready.unity, status: 'cli_missing', cli: false }, presets: ready.presets.map(p => p.id === 'unity' ? { ...p, spec: null } : p) });
    open(client); await settle();
    const select = within().querySelector<HTMLSelectElement>('.int-mcpi__preset-select')!;
    select.value = 'unity'; select.dispatchEvent(new Event('change')); await settle();
    expect(install().disabled).toBe(true);
    expect(button('Check Unity Editor')!.disabled).toBe(true);
    expect(problem('name')).toBe('');
    expect(problem('url')).toBe('');
    button('Check requirements again')!.click(); await settle();
    expect(field('command').value).toBe('unity');
    expect(install().disabled).toBe(false);
  });

  it('does not keep an old successful requirement state when a recheck fails', async () => {
    const client = fakeClient();
    open(client); await settle();
    const select = within().querySelector<HTMLSelectElement>('.int-mcpi__preset-select')!;
    select.value = 'unity'; select.dispatchEvent(new Event('change')); await settle();
    expect(install().disabled).toBe(false);
    client.mcpPresets.mockRejectedValueOnce(new Error('offline'));
    button('Check requirements again')!.click(); await settle();
    expect(install().disabled).toBe(true);
    expect(within().textContent).toContain('Connections could not be checked');
  });

  it('prepares a Unity connection for the selected project without installing it', async () => {
    const client = fakeClient();
    open(client);
    await settle();
    const select = within().querySelector<HTMLSelectElement>('.int-mcpi__preset-select');
    expect(select).not.toBeNull();
    select!.value = 'unity';
    select!.dispatchEvent(new Event('change'));
    await settle();
    expect(field('command').value).toBe('unity');
    expect(rows('args').map(row => row.querySelector<HTMLInputElement>('input')!.value)).toEqual(['mcp', '--project-path', '/projects/My Game']);
    expect(within().querySelector<HTMLInputElement>('input.int-mcpi__scope-input[value="local"]')!.checked).toBe(true);
    expect(client.installMcp).not.toHaveBeenCalled();
    expect(lines().some(line => line.includes('/projects/My Game'))).toBe(true);
  });

  it('limits Figma setup to its documented clients and preserves the normal install preview', async () => {
    const client = fakeClient();
    open(client);
    await settle();
    const select = within().querySelector<HTMLSelectElement>('.int-mcpi__preset-select');
    expect(select).not.toBeNull();
    select!.value = 'figma';
    select!.dispatchEvent(new Event('change'));
    await settle();
    expect(field('url').value).toBe('https://mcp.figma.com/mcp');
    expect(cli('antigravity').checked).toBe(false);
    expect(cli('antigravity').disabled).toBe(true);
    install().click();
    await settle();
    expect(client.installMcp).toHaveBeenCalledWith('p1', expect.objectContaining({ providers: ['claude-code', 'codex'], spec: expect.objectContaining({ url: 'https://mcp.figma.com/mcp' }) }));
  });

  it.each([undefined, 'codex'] as const)('starts Blender with one selected client, retaining a chosen CLI (%s)', async (preselect) => {
    const client = fakeClient();
    open(client, preselect ? { preselect } : {}); await settle();
    const select = within().querySelector<HTMLSelectElement>('.int-mcpi__preset-select')!;
    select.value = 'blender'; select.dispatchEvent(new Event('change')); await settle();
    expect(ALL.filter(provider => cli(provider).checked)).toEqual([preselect ?? 'claude-code']);
    expect(client.installMcp).not.toHaveBeenCalled();
    install().click(); await settle();
    expect(client.installMcp).toHaveBeenCalledWith('p1', expect.objectContaining({ providers: [preselect ?? 'claude-code'] }));
  });

  it('refreshes the installed list when continuing to the details page that is already open', async () => {
    const oldHash = location.hash;
    try {
      location.hash = '#/integrations/mcp-codex';
      const client = fakeClient();
      const { onDone } = open(client, { preselect: 'codex' });
      await fillValid(); install().click(); await settle();
      within().querySelector<HTMLButtonElement>('.int-mcpi__finish')!.click(); await settle();
      expect(onDone).toHaveBeenCalledWith(true);
      expect(location.hash).toBe('#/integrations/mcp-codex');
    } finally { location.hash = oldHash; }
  });
});

describe('the Add MCP server tile', () => {
  it('shows the copy, the count and a button that opens the dialog', () => {
    const onOpen = vi.fn();
    const tile = renderAddTile({ installed: 2, onOpen });
    expect(tile.classList.contains('int-tile')).toBe(true);
    expect(tile.querySelector('h3')!.textContent).toBe('Add MCP server');
    expect(tile.querySelector('.int-tile__title span')!.textContent).toBe('Any server, into any CLI');
    expect(tile.querySelector('.int-tile__description')!.textContent).toBe('Paste a link or a name, or fill in the details. Orqestria installs it into the CLIs you choose.');
    expect(tile.querySelector('.int-tile__detail')!.textContent).toBe('Installed from Orqestria: 2');
    expect(tile.querySelector('.int-tile__logo')!.textContent).toBe('+');
    expect(tile.querySelector('.kb-pill')).toBeNull();
    const add = button('Add server ›', tile)!;
    add.click();
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('leaves out the count line when the installs could not be loaded', () => {
    expect(renderAddTile({ installed: null, onOpen: () => undefined }).querySelector('.int-tile__detail')).toBeNull();
  });

  it('counts the shared installs and those of this project, not other projects’ local ones', () => {
    const row = (id: string, projectId: string | null): McpInstall => ({ id, provider: 'claude-code', name: id, scope: projectId ? 'local' : 'user', projectId, description: null, source: 'form', registryId: null, installedBy: 'me', installedAt: '' });
    expect(installedCount([row('a', null), row('b', 'p1'), row('c', 'p2'), row('d', null)], 'p1')).toBe(3);
  });

  it('sits after the CLI tiles on the Integrations page, and its dialog ticks only the CLIs that are ready', async () => {
    const snap = (provider: ProviderId, cli: McpSnapshot['cli'] = 'ok'): McpSnapshot => ({ provider, cli, checkedAt: new Date().toISOString(), servers: [], error: null });
    const client = {
      ...fakeClient(),
      sentry: async () => ({ integration: null, issues: [] }),
      mcp: async () => ({ snapshots: { 'claude-code': snap('claude-code'), codex: snap('codex'), antigravity: snap('antigravity', 'not_installed') }, assignments: [] }),
      team: async () => [],
      mcpInstalls: async (): Promise<McpInstall[]> => [
        { id: 'i1', provider: 'codex', name: 'docs', scope: null, projectId: null, description: null, source: 'form', registryId: null, installedBy: 'me', installedAt: '' },
        { id: 'i2', provider: 'claude-code', name: 'local', scope: 'local', projectId: 'p2', description: null, source: 'form', registryId: null, installedBy: 'me', installedAt: '' },
      ],
    };
    const root = document.createElement('div');
    await renderIntegrationsPage(root, { client: client as unknown as OrqestriaClient, projectId: 'p1', openWorkItem: () => undefined });
    const tiles = [...root.querySelectorAll('.int-tile')];
    expect(tiles.map((t) => t.querySelector('h3')!.textContent)).toEqual(['Sentry', 'DBHub', 'Cloudflare', 'Gemini', 'Flow', 'Flow Music', 'Claude Code', 'Codex', 'Antigravity', 'Add MCP server']);
    const addTile = root.querySelector('.int-mcpi-tile')!;
    expect(addTile.textContent).toContain('Installed from Orqestria: 1');
    button('Add server ›', addTile)!.click();
    expect(dialog()).not.toBeNull();
    expect(cli('claude-code').checked).toBe(true);
    expect(cli('codex').checked).toBe(true);
    expect(cli('antigravity').checked).toBe(false);
    expect(cli('antigravity').disabled).toBe(true);
    expect(cliLabel('antigravity').textContent).toContain('Not installed');
  });

  it('does not draw the page again when the dialog closes with nothing installed, and gives the focus back', async () => {
    const client = pageClient();
    const root = await page(client);
    const opener = button('Add server ›', root)!;
    opener.focus();
    opener.click();
    button('Cancel')!.click();
    await settle();
    expect(client.mcp).toHaveBeenCalledTimes(1);
    expect(root.querySelector('.int-mcpi-tile__open')).toBe(opener);
    expect(document.activeElement).toBe(opener);
  });

  it('draws the cards again after an install, and puts the focus on the new tile’s button', async () => {
    const client = pageClient();
    const root = await page(client);
    const opener = button('Add server ›', root)!;
    opener.focus();
    opener.click();
    await fillValid();
    install().click();
    await settle();
    button('Close')!.click();
    await settle();
    expect(client.mcp).toHaveBeenCalledTimes(2);
    const fresh = root.querySelector<HTMLButtonElement>('.int-mcpi-tile__open')!;
    expect(fresh).not.toBe(opener);
    expect(document.activeElement).toBe(fresh);
  });

  it('leaves another page alone when it took the cards’ place while the dialog was open', async () => {
    const client = pageClient();
    const root = await page(client);
    button('Add server ›', root)!.click();
    await fillValid();
    install().click();
    await settle();
    root.replaceChildren(document.createElement('p'));
    button('Close')!.click();
    await settle();
    expect(client.mcp).toHaveBeenCalledTimes(1);
    expect(root.querySelector('.int-tile')).toBeNull();
  });
});

describe('the add dialog', () => {
  it('prefills an owner-reviewed public connection without installing or accepting secret fields', async () => {
    const client = fakeClient();
    open(client, { preselect: 'antigravity', initialSpec: { name: 'cloud-tools', url: 'https://tools.example/mcp', headers: [{ name: 'Authorization', value: 'hidden-secret' }], command: 'unsafe' } as unknown as { name: string; url: string } });
    await settle();
    expect(field('name').value).toBe('cloud-tools');
    expect(field('url').value).toBe('https://tools.example/mcp');
    expect(rows('headers')).toHaveLength(0);
    expect(field('command').value).toBe('');
    expect(cli('antigravity').checked).toBe(true); expect(cli('codex').checked).toBe(false);
    expect(client.installMcp).not.toHaveBeenCalled();
    install().click(); await settle();
    expect(client.installMcp).toHaveBeenCalledOnce();
    expect(client.installMcp.mock.calls[0]?.[1].providers).toEqual(['antigravity']);
    expect(JSON.stringify(client.installMcp.mock.calls)).not.toContain('hidden-secret');
  });
  it('has the sections, fields and buttons of the mockup', async () => {
    const client = fakeClient();
    open(client);
    await settle();
    const d = within();
    expect(d.classList.contains('cai-dialog')).toBe(true);
    expect(d.classList.contains('cai-dialog--wide')).toBe(true);
    expect(d.querySelector('h2')!.textContent).toBe('Add an MCP server');
    const shown = () => [...d.querySelectorAll('.int-mcpi__sec')].filter((e) => !e.closest('[hidden]')).map((e) => e.textContent);
    expect(shown()).toEqual(['Ready-made connections', 'Fill from a link or a name', 'Server', 'These commands will run']);
    for (const text of ['Name', 'Description', 'Kind', 'URL', 'Headers', 'Install into', 'Claude Code scope']) expect(d.textContent).toContain(text);
    expect(button('Find')).toBeDefined();
    expect(button('Cancel')).toBeDefined();
    expect(install().disabled).toBe(true);
    kind('local');
    for (const text of ['Command', 'Arguments', 'Environment']) expect(d.textContent).toContain(text);
    expect(field('url').closest('[hidden]')).not.toBeNull();
    expect(field('command').closest('[hidden]')).toBeNull();
    // Every control has a name a screen reader can say.
    for (const control of d.querySelectorAll<HTMLInputElement>('input, button')) {
      const named = control.getAttribute('aria-label') || control.textContent?.trim() || (control.id && d.querySelector(`label[for="${control.id}"]`)) || control.closest('label');
      expect(named, control.outerHTML).toBeTruthy();
    }
  });

  describe('fill from the registry', () => {
    it('Find fills the form from the first hit, preferring its remote, and the person can pick another option or hit', async () => {
      const client = fakeClient({ searchMcpRegistry: vi.fn(async () => ({ hits: [context7, other] })) });
      open(client);
      type(within().querySelector<HTMLInputElement>('.int-mcpi__query')!, 'context7');
      button('Find')!.click();
      expect(status()).toBe('Searching the MCP registry…');
      await settle();
      expect(client.searchMcpRegistry).toHaveBeenCalledWith('context7');
      const hits = [...within().querySelectorAll<HTMLButtonElement>('.int-mcpi__hit')];
      expect(hits.map((h) => h.querySelector('.int-mcpi__hit-name')!.textContent)).toEqual(['context7', 'docs']);
      expect(hits[0]!.textContent).toContain('Up-to-date code docs for any library');
      expect(hits[0]!.textContent).toContain('Remote · npm');
      expect(hits[1]!.textContent).toContain('PyPI');
      expect(hits[0]!.getAttribute('aria-pressed')).toBe('true');
      expect(field('name').value).toBe('context7');
      expect(field('description').value).toBe('Up-to-date code docs for any library');
      expect(within().querySelector<HTMLInputElement>('input.int-mcpi__kind[value="remote"]')!.checked).toBe(true);
      expect(field('url').value).toBe('https://mcp.context7.com/mcp');
      expect(rows('headers').map((r) => r.querySelector<HTMLInputElement>('.int-mcpi__row-name')!.value)).toEqual(['CONTEXT7_API_KEY']);
      expect(rows('headers')[0]!.querySelector<HTMLInputElement>('.int-mcpi__row-value')!.type).toBe('password');

      // Each option of the picked hit, by kind and with its URL or command.
      const options = [...within().querySelectorAll<HTMLButtonElement>('.int-mcpi__options:not([hidden]) .int-mcpi__option')];
      expect(options.map((o) => o.querySelector('.int-mcpi__option-kind')!.textContent)).toEqual(['Remote', 'npm']);
      expect(options[0]!.textContent).toContain('https://mcp.context7.com/mcp');
      expect(options[1]!.textContent).toContain('npx -y @upstash/context7-mcp@1.0.0');
      options[1]!.click();
      expect(within().querySelector<HTMLInputElement>('input.int-mcpi__kind[value="local"]')!.checked).toBe(true);
      expect(field('command').value).toBe('npx');
      expect(rows('args').map((r) => r.querySelector<HTMLInputElement>('.int-mcpi__row-value')!.value)).toEqual(['-y', '@upstash/context7-mcp@1.0.0']);
      expect(rows('env').map((r) => r.querySelector<HTMLInputElement>('.int-mcpi__row-name')!.value)).toEqual(['CONTEXT7_API_KEY']);

      hits[1]!.click();
      expect(field('name').value).toBe('docs');
      expect(field('command').value).toBe('uvx');
      expect(within().querySelectorAll('.int-mcpi__options:not([hidden]) .int-mcpi__option')).toHaveLength(0);

      // A hand edit after the fill keeps where the form came from.
      type(field('name'), 'acme-docs');
      await settle();
      install().click();
      await settle();
      expect(client.installMcp).toHaveBeenCalledWith('p1', expect.objectContaining({ source: 'registry', registryId: 'io.github.acme/docs' }));
      expect(client.installMcp.mock.calls[0]![1].spec.name).toBe('acme-docs');
    });

    it('shows the URL or command of a hit with a single option too', async () => {
      const client = fakeClient({ searchMcpRegistry: vi.fn(async () => ({ hits: [context7, other] })) });
      open(client);
      type(within().querySelector<HTMLInputElement>('.int-mcpi__query')!, 'docs');
      button('Find')!.click();
      await settle();
      const hits = [...within().querySelectorAll<HTMLButtonElement>('.int-mcpi__hit')];
      expect(hits[1]!.querySelector('.int-mcpi__hit-detail')!.textContent).toBe('uvx acme-docs==2.0');
      // A hit with several options shows them as buttons instead.
      expect(hits[0]!.querySelector('.int-mcpi__hit-detail')).toBeNull();
    });

    it('never sends the query, fragment or user info of a link to the registry, only a word of it', async () => {
      const client = fakeClient();
      open(client);
      const query = within().querySelector<HTMLInputElement>('.int-mcpi__query')!;
      type(query, 'https://me:pw@mcp.example.test/mcp?key=abc#top');
      button('Find')!.click();
      await settle();
      expect(client.searchMcpRegistry).toHaveBeenLastCalledWith('mcp');
      // Without a scheme too, and a segment that looks like a token gives the host's name instead.
      type(query, 'mcp.example.com/mcp?api_key=SECRET');
      button('Find')!.click();
      await settle();
      expect(client.searchMcpRegistry).toHaveBeenLastCalledWith('mcp');
      type(query, 'https://mcp.example.com/u/a1b2c3d4e5f6g7h8i9j0');
      button('Find')!.click();
      await settle();
      expect(client.searchMcpRegistry).toHaveBeenLastCalledWith('example');
      // A GitHub link keeps its repository, and the README is read from that too.
      type(query, 'https://github.com/acme/tool?tab=readme-ov-file#install');
      button('Find')!.click();
      await settle();
      expect(client.searchMcpRegistry).toHaveBeenLastCalledWith('https://github.com/acme/tool');
      button('Read the README instead')!.click();
      await settle();
      expect(client.readmeFillMcp).toHaveBeenCalledWith('p1', 'https://github.com/acme/tool');
      // A name is sent as typed.
      type(query, 'context7 docs');
      button('Find')!.click();
      await settle();
      expect(client.searchMcpRegistry).toHaveBeenLastCalledWith('context7 docs');
      expect(JSON.stringify(client.searchMcpRegistry.mock.calls)).not.toMatch(/SECRET|key=|pw@|a1b2c3/);
    });

    it('sends nothing for an install line, and says to paste a link or a name, or fill in the form', async () => {
      const client = fakeClient();
      open(client);
      const query = within().querySelector<HTMLInputElement>('.int-mcpi__query')!;
      for (const line of ['claude mcp add x -H "Authorization: Bearer SECRET" https://x.example.test/mcp', 'npx -y pkg --token SECRET', 'http://localhost:3000']) {
        type(query, line);
        button('Find')!.click();
        await settle();
        expect(status()).toBe('Paste a link or a name to search; for an install line, fill in the form below');
        expect(button('Read the README instead')!.hidden).toBe(true);
      }
      expect(client.searchMcpRegistry).not.toHaveBeenCalled();
      expect(client.readmeFillMcp).not.toHaveBeenCalled();
    });

    it.each([
      ['https://github.com/upstash/context7.git', 'context7'],
      ['github.com/upstash/context7', 'context7'],
      ['  context7  ', 'context7'],
      ['up-to-date docs', 'up-to-date docs'],
      ['mcp.example.com/mcp?api_key=SECRET', 'mcp'],
      ['https://mcp.example.com/u/a1b2c3d4e5f6g7h8i9j0', 'example'],
      ['https://docs.example.co.uk/u/abcdef0123456789abcdef', 'example'],
      ['https://mcp.context7.com/', 'context7'],
      ['io.github.upstash/context7', 'context7'],
      ['https://gitlab.com/acme/tool.git', 'tool'],
      ['https://me:s3cret@example.test/servers/acme-docs/?token=1', 'acme-docs'],
      ['example.test:8443/servers/acme', 'acme'],
      ['claude mcp add context7 -H "Authorization: Bearer SECRET" https://mcp.example.com/mcp', null],
      ['context7 --api-key sk-live-0123456789abcdef', null],
      ['deadbeefcafe0123', null],
      ['a b&c=d', null],
      ['user@example.test', null],
      ['http://127.0.0.1:8080/x', null],
      ['https://localhost/a1b2c3d4e5f6g7h8i9j0', null],
      ['x'.repeat(101), null],
      ['', null],
    ])('reads %j as the runtime does (registrySearchWord)', (input, word) => {
      expect(registrySearchWord(input)).toBe(word);
    });

    it('leaves the form as the person set it when the README answers after they changed it', async () => {
      let answer!: (value: McpReadmeFill) => void;
      const client = fakeClient({ readmeFillMcp: vi.fn(() => new Promise<McpReadmeFill>((resolve) => { answer = resolve; })) });
      open(client);
      type(within().querySelector<HTMLInputElement>('.int-mcpi__query')!, 'github.com/acme/tool');
      button('Find')!.click();
      await settle();
      button('Read the README instead')!.click();
      type(field('name'), 'mine');
      answer({ spec: { name: 'tool', kind: 'local', command: 'npx' } });
      await settle();
      expect(field('name').value).toBe('mine');
      expect(field('command').value).toBe('');
      expect(status()).toBe('The README was read after you changed the form, so the form was left as you set it.');
      await fillValid();
      install().click();
      await settle();
      expect(client.installMcp.mock.calls[0]![1].source).toBe('form');
    });

    it('fills nothing from a search that answers after the person changed the form, and lists its hits to pick from', async () => {
      let answer!: (value: McpRegistrySearch) => void;
      const client = fakeClient({ searchMcpRegistry: vi.fn(() => new Promise<McpRegistrySearch>((resolve) => { answer = resolve; })) });
      open(client);
      type(within().querySelector<HTMLInputElement>('.int-mcpi__query')!, 'context7');
      button('Find')!.click();
      type(field('name'), 'mine');
      answer({ hits: [context7] });
      await settle();
      expect(field('name').value).toBe('mine');
      expect(status()).toBe('You changed the form while it searched, so nothing was filled in; pick a server to fill the form.');
      expect(within().querySelector('.int-mcpi__hit')!.getAttribute('aria-pressed')).toBe('false');
      within().querySelector<HTMLButtonElement>('.int-mcpi__hit')!.click();
      expect(field('name').value).toBe('context7');
    });

    it('drops a README answer once the person picked a hit, and stops saying it reads the README', async () => {
      let answer!: (value: McpReadmeFill) => void;
      const client = fakeClient({
        searchMcpRegistry: vi.fn(async () => ({ hits: [context7, other] })),
        readmeFillMcp: vi.fn(() => new Promise<McpReadmeFill>((resolve) => { answer = resolve; })),
      });
      open(client);
      type(within().querySelector<HTMLInputElement>('.int-mcpi__query')!, 'github.com/upstash/context7');
      button('Find')!.click();
      await settle();
      button('Read the README instead')!.click();
      expect(status()).toContain('Reading the README');
      within().querySelectorAll<HTMLButtonElement>('.int-mcpi__hit')[1]!.click();
      expect(status()).not.toContain('Reading the README');
      expect(button('Read the README instead')!.disabled).toBe(false);
      answer({ spec: { name: 'from-readme', kind: 'local', command: 'npx' } });
      await settle();
      expect(field('name').value).toBe('docs');
    });

    it('forgets the registry entry once a later Find fills nothing, or the person clears the form', async () => {
      const search = vi.fn(async (query: string): Promise<McpRegistrySearch> => (query === 'context7' ? { hits: [context7] } : { hits: [] }));
      const client = fakeClient({ searchMcpRegistry: search });
      open(client, { preselect: 'claude-code' });
      const query = within().querySelector<HTMLInputElement>('.int-mcpi__query')!;
      type(query, 'context7');
      button('Find')!.click();
      await settle();
      type(query, 'nothing-like-it');
      button('Find')!.click();
      await settle();
      install().click();
      await settle();
      expect(client.installMcp.mock.calls[0]![1]).toMatchObject({ source: 'form' });
      expect(client.installMcp.mock.calls[0]![1].registryId).toBeUndefined();

      // A fill, then the person clears name, description, URL and command: the form is theirs again.
      type(query, 'context7');
      button('Find')!.click();
      await settle();
      for (const name of ['name', 'description', 'url']) type(field(name), '');
      await fillValid();
      install().click();
      await settle();
      expect(client.installMcp.mock.calls[1]![1]).toMatchObject({ source: 'form' });
      expect(client.installMcp.mock.calls[1]![1].registryId).toBeUndefined();
    });

    it('Enter in the input runs Find too', async () => {
      const client = fakeClient({ searchMcpRegistry: vi.fn(async () => ({ hits: [context7] })) });
      open(client);
      const query = within().querySelector<HTMLInputElement>('.int-mcpi__query')!;
      type(query, 'context7');
      query.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await settle();
      expect(client.searchMcpRegistry).toHaveBeenCalledTimes(1);
      expect(field('name').value).toBe('context7');
    });

    it('ignores an older answer once a newer Find was started', async () => {
      const answers: Array<(value: McpRegistrySearch) => void> = [];
      const client = fakeClient({ searchMcpRegistry: vi.fn(() => new Promise<McpRegistrySearch>((resolve) => answers.push(resolve))) });
      open(client);
      const query = within().querySelector<HTMLInputElement>('.int-mcpi__query')!;
      type(query, 'context7');
      button('Find')!.click();
      type(query, 'docs');
      button('Find')!.click();
      answers[1]!({ hits: [other] });
      await settle();
      expect(field('name').value).toBe('docs');
      answers[0]!({ hits: [context7] });
      await settle();
      expect(field('name').value).toBe('docs');
      expect([...within().querySelectorAll('.int-mcpi__hit-name')].map((e) => e.textContent)).toEqual(['docs']);
    });

    it('says when nothing was found, and keeps the form usable while it searches', async () => {
      let answer!: (value: McpRegistrySearch) => void;
      const client = fakeClient({ searchMcpRegistry: vi.fn(() => new Promise<McpRegistrySearch>((resolve) => { answer = resolve; })) });
      open(client);
      type(within().querySelector<HTMLInputElement>('.int-mcpi__query')!, 'nothing-like-it');
      button('Find')!.click();
      expect(field('name').disabled).toBe(false);
      type(field('name'), 'mine');
      answer({ hits: [] });
      await settle();
      expect(status()).toBe('Nothing found; fill in the form below');
      expect(button('Read the README instead')?.hidden ?? true).toBe(true);
      expect(field('name').value).toBe('mine');
    });

    it('offers the README for a GitHub link the registry does not know, and fills the form from it', async () => {
      const readme: McpServerSpec = { name: 'tool', description: 'A tool', kind: 'local', command: 'npx', args: [{ value: '-y' }, { value: 'acme-tool' }], env: [{ name: 'ACME_TOKEN', value: '' }] };
      let answer!: (value: McpReadmeFill) => void;
      const client = fakeClient({ readmeFillMcp: vi.fn(() => new Promise<McpReadmeFill>((resolve) => { answer = resolve; })) });
      open(client);
      type(within().querySelector<HTMLInputElement>('.int-mcpi__query')!, 'https://github.com/acme/tool');
      button('Find')!.click();
      await settle();
      expect(status()).not.toContain('Nothing found');
      const readmeButton = button('Read the README instead')!;
      expect(readmeButton.hidden).toBe(false);
      readmeButton.click();
      expect(client.readmeFillMcp).toHaveBeenCalledWith('p1', 'https://github.com/acme/tool');
      expect(status()).toContain('Reading the README');
      answer({ spec: readme });
      await settle();
      expect(field('name').value).toBe('tool');
      expect(field('command').value).toBe('npx');
      expect(rows('env').map((r) => r.querySelector<HTMLInputElement>('.int-mcpi__row-name')!.value)).toEqual(['ACME_TOKEN']);
      install().click();
      await settle();
      expect(client.installMcp.mock.calls[0]![1]).toMatchObject({ source: 'readme' });
      expect(client.installMcp.mock.calls[0]![1].registryId).toBeUndefined();
    });

    it('says the registry did not answer, and offers the README only for a GitHub link', async () => {
      const client = fakeClient({ searchMcpRegistry: vi.fn(async () => ({ error: 'unreachable' })) });
      open(client);
      const query = within().querySelector<HTMLInputElement>('.int-mcpi__query')!;
      type(query, 'context7');
      button('Find')!.click();
      await settle();
      // A name has no README to read: the form is all there is.
      expect(status()).toBe('The MCP registry did not answer; fill in the form below.');
      expect(button('Read the README instead')!.hidden).toBe(true);
      type(query, 'github.com/upstash/context7');
      button('Find')!.click();
      await settle();
      expect(status()).toBe('The MCP registry did not answer; fill in the form, or read the README.');
      expect(button('Read the README instead')!.hidden).toBe(false);
    });

    it('shows the command of a hit with a single option on a line of its own, wrapping anywhere', async () => {
      const client = fakeClient({ searchMcpRegistry: vi.fn(async () => ({ hits: [other] })) });
      open(client);
      type(within().querySelector<HTMLInputElement>('.int-mcpi__query')!, 'docs');
      button('Find')!.click();
      await settle();
      const detail = within().querySelector('.int-mcpi__hit-detail')!;
      expect(detail.textContent).toBe('uvx acme-docs==2.0');
      // jsdom applies no stylesheet: the rule itself is what the page gets (packages/ui/src/knowledge.css).
      const css = readFileSync(join(__dirname, '../src/knowledge.css'), 'utf8');
      const rule = /\.int-mcpi__hit-detail \{([^}]*)\}/.exec(css)?.[1] ?? '';
      expect(rule).toMatch(/flex-basis: 100%/);
      expect(rule).toMatch(/min-width: 0/);
      expect(rule).toMatch(/overflow-wrap: anywhere/);
      expect(rule).toMatch(/font-family: var\(--cai-font-mono\)/);
      expect(rule).toMatch(/color: var\(--cai-text-muted\)/);
    });

    it.each([
      ['unreadable', 'Could not read an install line from the README; fill in the form'],
      ['not_found', 'This repository has no README to read; fill in the form'],
      ['too_large', 'The README is over 200 KB, too large to read; fill in the form'],
      ['no_cli', 'Reading a README needs Claude Code or Codex, installed and signed in; fill in the form'],
      ['unreachable', 'GitHub did not answer; try again, or fill in the form'],
      ['not_github', 'Only a github.com/<owner>/<repo> link has a README to read'],
    ] as const)('words the README error %s', async (error, text) => {
      const client = fakeClient({ readmeFillMcp: vi.fn(async () => ({ error })) });
      open(client);
      type(within().querySelector<HTMLInputElement>('.int-mcpi__query')!, 'github.com/acme/tool');
      button('Find')!.click();
      await settle();
      button('Read the README instead')!.click();
      await settle();
      expect(status()).toBe(text);
    });
  });

  describe('the preview', () => {
    it('sends every filled secret as the placeholder and an unset one as empty, never the secret itself', async () => {
      const client = fakeClient();
      open(client);
      await fillRemote();
      const headerValue = rows('headers')[0]!.querySelector<HTMLInputElement>('.int-mcpi__row-value')!;
      expect(headerValue.type).toBe('password');
      const last = client.previewMcpInstall.mock.calls.at(-1)!;
      expect(last[0].headers).toEqual([{ name: 'Authorization', value: MCP_SECRET_PLACEHOLDER }, { name: 'X-Team', value: '' }]);
      expect(last[1]).toEqual(ALL);
      expect(JSON.stringify(client.previewMcpInstall.mock.calls)).not.toContain(SECRET);
      // One line per ticked CLI: Claude Code and Antigravity show the masked command; Codex cannot take headers.
      expect(lines()).toEqual([
        expect.stringContaining('claude-code mcp add context7 https://mcp.context7.com/mcp -H "Authorization: ••••"'),
        expect.stringContaining('antigravity mcp add context7'),
      ]);
      expect(within().textContent).not.toContain(SECRET);
    });

    it('sends a URL with its query and its fragment as the placeholder, never the query or fragment itself', async () => {
      const client = fakeClient();
      open(client, { preselect: 'claude-code' });
      type(field('name'), 'context7');
      type(field('url'), 'https://mcp.context7.com/mcp?key=abc#frag');
      await settle();
      expect(client.previewMcpInstall.mock.calls.at(-1)![0].url).toBe(`https://mcp.context7.com/mcp?${MCP_SECRET_PLACEHOLDER}#${MCP_SECRET_PLACEHOLDER}`);
      expect(JSON.stringify(client.previewMcpInstall.mock.calls)).not.toContain('key=abc');
      expect(JSON.stringify(client.previewMcpInstall.mock.calls)).not.toContain('frag');
      install().click();
      await settle();
      expect(client.installMcp.mock.calls[0]![1].spec.url).toBe('https://mcp.context7.com/mcp?key=abc#frag');

      // A fragment alone is masked too, so the shown command has it as the install does.
      type(field('url'), 'https://mcp.context7.com/mcp#frag');
      await settle();
      expect(client.previewMcpInstall.mock.calls.at(-1)![0].url).toBe(`https://mcp.context7.com/mcp#${MCP_SECRET_PLACEHOLDER}`);
      expect(lines()[0]).toContain('https://mcp.context7.com/mcp#••••');
      expect(JSON.stringify(client.previewMcpInstall.mock.calls)).not.toContain('frag');

      // A URL without a query goes as typed; a query the URL check would refuse is still refused.
      type(field('url'), 'https://mcp.context7.com/mcp');
      await settle();
      expect(client.previewMcpInstall.mock.calls.at(-1)![0].url).toBe('https://mcp.context7.com/mcp');
      type(field('url'), 'https://mcp.context7.com/mcp?key=a b');
      await settle();
      expect(problem('url')).toBe('Use an https:// address (http:// only for localhost), with no user name or password in it');
      expect(install().disabled).toBe(true);
      // A user name and password in it go as the placeholder too (the runtime refuses them either way).
      type(field('url'), 'https://me:pw@mcp.context7.com/mcp');
      await settle();
      expect(client.previewMcpInstall.mock.calls.at(-1)![0].url).toBe(`https://${MCP_SECRET_PLACEHOLDER}@mcp.context7.com/mcp`);
      expect(JSON.stringify(client.previewMcpInstall.mock.calls)).not.toContain('me:pw');
    });

    it('ignores an older preview that answers last, and binds Install to the newest', async () => {
      const answers: Array<() => void> = [];
      const previewMcpInstall = vi.fn((spec: McpServerSpec, providers: ProviderId[]) => new Promise<McpPreview>((resolve) => answers.push(() => resolve(fakePreview(spec, providers)))));
      const client = fakeClient({ previewMcpInstall });
      open(client, { preselect: 'claude-code' });
      await vi.advanceTimersByTimeAsync(300);
      answers.shift()!();
      type(field('name'), 'bad name');
      type(field('url'), 'https://mcp.context7.com/mcp');
      await vi.advanceTimersByTimeAsync(300);
      type(field('name'), 'context7');
      await vi.advanceTimersByTimeAsync(300);
      expect(previewMcpInstall).toHaveBeenCalledTimes(3);
      const [older, newer] = answers;
      newer!();
      await vi.advanceTimersByTimeAsync(0);
      expect(install().disabled).toBe(false);
      older!();
      await vi.advanceTimersByTimeAsync(0);
      expect(install().disabled).toBe(false);
      expect(problem('name')).toBe('');
      expect(lines()[0]).toContain('mcp add context7');
      install().click();
      await settle();
      expect(client.installMcp.mock.calls[0]![1].spec.name).toBe('context7');
    });

    it('says under its command what else a CLI changes: the Antigravity grant, and Codex rewriting its config.toml', async () => {
      const client = fakeClient();
      open(client);
      await fillValid();
      const notes = (provider: string) => [...within().querySelectorAll('.int-mcpi__line')]
        .find((line) => line.querySelector('.int-mcpi__line-cli')?.textContent === provider)?.querySelector('.int-mcpi__line-note')?.textContent ?? null;
      expect(notes('Antigravity')).toBe("Orqestria also allows mcp(context7/*) in Antigravity's settings");
      expect(notes('Codex')).toBe('Codex rewrites its config.toml when it adds or removes a server');
      expect(notes('Claude Code')).toBeNull();
      // A line without a command has no note either.
      type(field('name'), 'a b');
      await settle();
      expect(within().querySelectorAll('.int-mcpi__line-note')).toHaveLength(0);
    });

    it('masks the environment values and the arguments marked secret of a local server', async () => {
      const client = fakeClient();
      open(client);
      kind('local');
      type(field('name'), 'tool');
      type(field('command'), 'npx');
      button('+ Add argument')!.click();
      button('+ Add argument')!.click();
      const [plain, secret] = rows('args');
      type(plain!.querySelector<HTMLInputElement>('.int-mcpi__row-value')!, 'acme-tool');
      const lock = secret!.querySelector<HTMLButtonElement>('.int-mcpi__lock')!;
      expect(lock.getAttribute('aria-pressed')).toBe('false');
      lock.click();
      expect(lock.getAttribute('aria-pressed')).toBe('true');
      expect(secret!.querySelector<HTMLInputElement>('.int-mcpi__row-value')!.type).toBe('password');
      type(secret!.querySelector<HTMLInputElement>('.int-mcpi__row-value')!, SECRET);
      button('+ Add variable')!.click();
      button('+ Add variable')!.click();
      const [token, unset] = rows('env');
      type(token!.querySelector<HTMLInputElement>('.int-mcpi__row-name')!, 'ACME_TOKEN');
      type(token!.querySelector<HTMLInputElement>('.int-mcpi__row-value')!, SECRET);
      type(unset!.querySelector<HTMLInputElement>('.int-mcpi__row-name')!, 'ACME_REGION');
      expect(token!.querySelector<HTMLInputElement>('.int-mcpi__row-value')!.type).toBe('password');
      await settle();
      const spec = client.previewMcpInstall.mock.calls.at(-1)![0];
      expect(spec.args).toEqual([{ value: 'acme-tool' }, { value: MCP_SECRET_PLACEHOLDER, secret: true }]);
      expect(spec.env).toEqual([{ name: 'ACME_TOKEN', value: MCP_SECRET_PLACEHOLDER }, { name: 'ACME_REGION', value: '' }]);
      expect(JSON.stringify(client.previewMcpInstall.mock.calls)).not.toContain(SECRET);
      expect(lines()[0]).toContain('npx acme-tool ••••');

      // Unlocking a secret argument clears it: a secret is not shown again once typed.
      lock.click();
      expect(secret!.querySelector<HTMLInputElement>('.int-mcpi__row-value')!.type).toBe('text');
      expect(secret!.querySelector<HTMLInputElement>('.int-mcpi__row-value')!.value).toBe('');
    });

    it('asks for the form before it words its problems', async () => {
      const client = fakeClient();
      open(client);
      await settle();
      expect(lines()).toEqual([]);
      expect(within().querySelector('.int-mcpi__preview')!.textContent).toBe('Fill in the form to see the commands');
      expect(problem('name')).toBe('');
    });

    it('waits for the person to stop typing, and runs one preview for a burst of input', async () => {
      const client = fakeClient();
      open(client);
      await settle();
      const before = client.previewMcpInstall.mock.calls.length;
      for (const value of ['c', 'co', 'con', 'context7']) type(field('name'), value);
      await vi.advanceTimersByTimeAsync(100);
      expect(client.previewMcpInstall.mock.calls.length).toBe(before);
      await settle();
      expect(client.previewMcpInstall.mock.calls.length).toBe(before + 1);
      expect(client.previewMcpInstall.mock.calls.at(-1)![0].name).toBe('context7');
    });

    it('words the problems next to their fields and in the preview lines', async () => {
      const client = fakeClient();
      open(client);
      type(field('name'), 'bad name');
      await settle();
      expect(problem('name')).toBe('The name takes letters, digits, - and _ (up to 64), and cannot start with -');
      expect(field('name').getAttribute('aria-invalid')).toBe('true');
      // The URL was not touched yet: its problem shows only in the preview.
      expect(problem('url')).toBe('');
      expect(lines()).toHaveLength(3);
      expect(lines()[0]).toContain("Enter the server's URL");
      type(field('url'), 'https://example.com/mcp');
      type(field('name'), 'good');
      await settle();
      expect(problem('name')).toBe('');
      expect(field('name').hasAttribute('aria-invalid')).toBe(false);
      expect(install().disabled).toBe(false);
    });

    it('keeps Install off while the preview is pending, while problems exist and while no CLI is ticked', async () => {
      const client = fakeClient();
      open(client);
      type(field('name'), 'context7');
      type(field('url'), 'https://mcp.context7.com/mcp');
      expect(install().disabled).toBe(true);
      await settle();
      expect(install().disabled).toBe(false);
      for (const provider of ALL) choose(cli(provider), false);
      expect(install().disabled).toBe(true);
      expect(lines()).toEqual([]);
      expect(within().querySelector('.int-mcpi__preview')!.textContent).toContain('Tick a CLI to see its command');
      choose(cli('codex'));
      expect(install().disabled).toBe(false);
      type(field('url'), '');
      await settle();
      expect(install().disabled).toBe(true);
    });

    it('shows the scope only while Claude Code is ticked, and sends This project only as the local scope', async () => {
      const client = fakeClient();
      open(client);
      const scope = within().querySelector<HTMLElement>('.int-mcpi__scope')!;
      expect(scope.hidden).toBe(false);
      expect(scope.querySelector<HTMLInputElement>('input[value="user"]')!.checked).toBe(true);
      expect(scope.textContent).toContain('All projects');
      expect(scope.textContent).toContain('This project only');
      choose(scope.querySelector<HTMLInputElement>('input[value="local"]')!);
      type(field('name'), 'context7');
      type(field('url'), 'https://mcp.context7.com/mcp');
      await settle();
      expect(client.previewMcpInstall.mock.calls.at(-1)![0].claudeScope).toBe('local');
      choose(cli('claude-code'), false);
      expect(scope.hidden).toBe(true);
    });
  });

  describe('which CLIs it installs into', () => {
    it('disables a CLI that is not ready, with its reason', async () => {
      const client = fakeClient();
      open(client, { providersOk: ['claude-code', 'codex'], unavailable: { antigravity: 'not_signed_in' } });
      await settle();
      expect(cli('antigravity').disabled).toBe(true);
      expect(cli('antigravity').checked).toBe(false);
      expect(cliLabel('antigravity').textContent).toContain('Antigravity');
      expect(cliLabel('antigravity').textContent).toContain('Not signed in');
      expect(cli('claude-code').checked).toBe(true);
      expect(client.previewMcpInstall.mock.calls.at(-1)![1]).toEqual(['claude-code', 'codex']);
    });

    it('disables Codex for a remote server with headers, with the reason, and offers it again without them', async () => {
      const client = fakeClient();
      open(client);
      await fillRemote();
      expect(cli('codex').disabled).toBe(true);
      expect(cli('codex').checked).toBe(false);
      expect(cliLabel('codex').textContent).toContain(CODEX_HEADERS);
      install().click();
      await settle();
      expect(client.installMcp.mock.calls[0]![1].providers).toEqual(['claude-code', 'antigravity']);

      type(rows('headers')[0]!.querySelector<HTMLInputElement>('.int-mcpi__row-value')!, '');
      await settle();
      expect(cli('codex').disabled).toBe(false);
      expect(cli('codex').checked).toBe(true);
      expect(cliLabel('codex').textContent).not.toContain(CODEX_HEADERS);
    });

    it('says Codex may open the browser for a remote server, only while Codex is ticked', async () => {
      const client = fakeClient();
      open(client);
      type(field('name'), 'context7');
      type(field('url'), 'https://mcp.context7.com/mcp');
      await settle();
      const note = () => within().querySelector<HTMLElement>('.int-mcpi__codex-signin')!;
      expect(note().textContent).toBe('Codex may open your browser to sign in; the install then waits up to 30 seconds.');
      expect(note().hidden).toBe(false);
      choose(cli('codex'), false);
      await settle();
      expect(note().hidden).toBe(true);
      choose(cli('codex'));
      await settle();
      expect(note().hidden).toBe(false);
      // A local server starts no sign-in in Codex's add.
      kind('local');
      await settle();
      expect(note().hidden).toBe(true);
    });

    it('ticks only the CLI it was opened from', async () => {
      const client = fakeClient();
      open(client, { preselect: 'codex' });
      await settle();
      expect(ALL.map((provider) => cli(provider).checked)).toEqual([false, true, false]);
      expect(within().querySelector<HTMLElement>('.int-mcpi__scope')!.hidden).toBe(true);
    });
  });

  describe('Install', () => {
    it('sends the real spec once and shows a line per CLI, with the sign-in hints of a remote server', async () => {
      let answer!: (value: McpInstallResult[]) => void;
      const client = fakeClient({ installMcp: vi.fn(() => new Promise<McpInstallResult[]>((resolve) => { answer = resolve; })) });
      const { onDone } = open(client);
      type(field('name'), 'context7');
      type(field('description'), 'Docs for every library');
      type(field('url'), 'https://mcp.context7.com/mcp?key=abc');
      await settle();
      install().click();
      install().click();
      expect(install().disabled).toBe(true);
      expect(client.installMcp).toHaveBeenCalledTimes(1);
      expect(client.installMcp).toHaveBeenCalledWith('p1', {
        spec: { name: 'context7', description: 'Docs for every library', kind: 'remote', url: 'https://mcp.context7.com/mcp?key=abc', headers: [], claudeScope: 'user' },
        providers: ALL,
        source: 'form',
      });
      answer([
        { provider: 'claude-code', outcome: 'installed' },
        { provider: 'codex', outcome: 'failed', reason: 'codex: bad url ••••' },
        { provider: 'antigravity', outcome: 'skipped', reason: 'Antigravity already has a server with this name' },
      ]);
      await settle();
      const results = within().querySelector('.int-mcpi__results')!;
      expect(results.getAttribute('aria-live')).toBe('polite');
      const items = [...results.querySelectorAll('li')].map((li) => li.textContent ?? '');
      expect(items[0]).toContain('✓');
      expect(items[0]).toContain('Claude Code');
      expect(items[0]).toContain('installed');
      expect(items[1]).toContain('✗');
      expect(items[1]).toContain('failed');
      expect(items[1]).toContain('codex: bad url ••••');
      expect(items[2]).toContain('skipped');
      expect(items[2]).toContain('Antigravity already has a server with this name');
      expect(results.textContent).toContain('Sign in: /mcp in Claude Code');
      expect(results.textContent).not.toContain('codex mcp login');
      // Done: Install stays off until the form changes, and Cancel became Close.
      expect(install().disabled).toBe(true);
      expect(button('Cancel')).toBeUndefined();
      button('Close')!.click();
      expect(dialog()).toBeNull();
      expect(onDone).toHaveBeenCalledTimes(1);
      expect(onDone).toHaveBeenCalledWith(true);
      expect(client.installMcp).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(client.previewMcpInstall.mock.calls)).not.toContain('key=abc');
    });

    it('stays open while it installs: Cancel is off and Escape does nothing until the results show', async () => {
      let answer!: (value: McpInstallResult[]) => void;
      const client = fakeClient({ installMcp: vi.fn(() => new Promise<McpInstallResult[]>((resolve) => { answer = resolve; })) });
      const { onDone } = open(client, { preselect: 'claude-code' });
      await fillValid();
      install().click();
      // Each CLI lists its servers first (Claude Code can take a minute): the dialog says it may take a while.
      expect(within().querySelector('.int-mcpi__results')!.textContent).toContain('Installing…');
      expect(within().querySelector('.int-mcpi__results')!.textContent).toContain('This can take a few minutes; each CLI checks its servers first');
      expect(button('Cancel')!.disabled).toBe(true);
      button('Cancel')!.click();
      const escape = new Event('cancel', { cancelable: true });
      within().dispatchEvent(escape);
      expect(escape.defaultPrevented).toBe(true);
      expect(dialog()).not.toBeNull();
      expect(dialog()!.open).toBe(true);
      expect(onDone).not.toHaveBeenCalled();
      answer([{ provider: 'claude-code', outcome: 'installed' }]);
      await settle();
      expect(within().querySelector('.int-mcpi__results')!.textContent).toContain('installed');
      expect(button('Close')!.disabled).toBe(false);
      const after = new Event('cancel', { cancelable: true });
      within().dispatchEvent(after);
      expect(after.defaultPrevented).toBe(false);
      button('Close')!.click();
      expect(onDone).toHaveBeenCalledTimes(1);
      expect(onDone).toHaveBeenCalledWith(true);
    });

    it('tells the page only once the install answered when the dialog is closed while it runs', async () => {
      let answer!: (value: McpInstallResult[]) => void;
      const client = fakeClient({ installMcp: vi.fn(() => new Promise<McpInstallResult[]>((resolve) => { answer = resolve; })) });
      const { onDone } = open(client, { preselect: 'claude-code' });
      await fillValid();
      install().click();
      within().close();
      expect(dialog()).toBeNull();
      expect(onDone).not.toHaveBeenCalled();
      answer([{ provider: 'claude-code', outcome: 'installed' }]);
      await settle();
      expect(onDone).toHaveBeenCalledTimes(1);
      expect(onDone).toHaveBeenCalledWith(true);
    });

    it('offers Install again when the person changed the form while it installed', async () => {
      let answer!: (value: McpInstallResult[]) => void;
      const client = fakeClient({ installMcp: vi.fn(() => new Promise<McpInstallResult[]>((resolve) => { answer = resolve; })) });
      open(client, { preselect: 'claude-code' });
      await fillValid();
      install().click();
      type(field('description'), 'Docs');
      await settle();
      answer([{ provider: 'claude-code', outcome: 'installed' }]);
      await settle();
      expect(install().disabled).toBe(false);
    });

    it('shows the Codex sign-in for a remote server it installed', async () => {
      const client = fakeClient();
      open(client, { preselect: 'codex' });
      type(field('name'), 'higgsfield');
      type(field('url'), 'https://mcp.higgsfield.ai/mcp');
      await settle();
      install().click();
      await settle();
      expect(within().querySelector('.int-mcpi__results')!.textContent).toContain('Sign in: codex mcp login higgsfield');
    });

    it('gives no sign-in hint for a local server', async () => {
      const client = fakeClient();
      open(client);
      kind('local');
      type(field('name'), 'tool');
      type(field('command'), 'npx');
      await settle();
      install().click();
      await settle();
      expect(within().querySelector('.int-mcpi__results')!.textContent).not.toContain('Sign in');
    });

    it('sends the secrets themselves, only on Install', async () => {
      const client = fakeClient();
      open(client, { preselect: 'claude-code' });
      await fillRemote();
      expect(client.installMcp).not.toHaveBeenCalled();
      install().click();
      await settle();
      expect(client.installMcp).toHaveBeenCalledTimes(1);
      expect(client.installMcp.mock.calls[0]![1].spec.headers).toEqual([{ name: 'Authorization', value: SECRET }, { name: 'X-Team', value: '' }]);
      expect(JSON.stringify(client.previewMcpInstall.mock.calls)).not.toContain(SECRET);
    });

    it('can be tried again as it is when no CLI installed it', async () => {
      const installMcp = vi.fn(async (_p: string, input: McpInstallInput): Promise<McpInstallResult[]> => input.providers.map((provider) => ({ provider, outcome: 'failed', reason: 'timed out' })));
      const client = fakeClient({ installMcp });
      open(client);
      type(field('name'), 'context7');
      type(field('url'), 'https://mcp.context7.com/mcp');
      await settle();
      install().click();
      await settle();
      expect(install().disabled).toBe(false);
      install().click();
      await settle();
      expect(installMcp).toHaveBeenCalledTimes(2);
    });

    it('shows the message of an install the runtime refused, and lets the person try again', async () => {
      const installMcp = vi.fn(async () => { throw new ApiError(400, 'validation_error', 'The name is taken', undefined); });
      const client = fakeClient({ installMcp });
      open(client);
      type(field('name'), 'context7');
      type(field('url'), 'https://mcp.context7.com/mcp');
      await settle();
      install().click();
      await settle();
      expect(within().querySelector('.int-mcpi__results')!.textContent).toContain('The name is taken');
      expect(install().disabled).toBe(false);
      expect(button('Cancel')).toBeDefined();
    });

    it.each<[string, McpInstallResult['outcome'][] | 'throws', boolean]>([
      ['every CLI failed', ['failed', 'failed', 'failed'], true],
      ['one CLI installed', ['skipped', 'installed', 'skipped'], true],
      ['every CLI skipped it', ['skipped', 'skipped', 'skipped'], false],
      ['the install call threw (nobody knows what ran)', 'throws', true],
    ])('tells the page to read the lists again unless nothing can have changed: %s', async (_, outcomes, reload) => {
      const installMcp = vi.fn(async (_p: string, input: McpInstallInput): Promise<McpInstallResult[]> => {
        if (outcomes === 'throws') throw new ApiError(500, 'internal', 'The connection was lost', undefined);
        return input.providers.map((provider, index) => ({ provider, outcome: outcomes[index]!, reason: 'why' }));
      });
      const client = fakeClient({ installMcp });
      const { onDone } = open(client);
      await fillValid();
      install().click();
      await settle();
      within().close();
      expect(onDone).toHaveBeenCalledTimes(1);
      expect(onDone).toHaveBeenCalledWith(reload);
    });

    it('clears the secrets when it closes, and starts empty when opened again', async () => {
      const client = fakeClient();
      const { onDone } = open(client);
      await fillRemote();
      const value = rows('headers')[0]!.querySelector<HTMLInputElement>('.int-mcpi__row-value')!;
      button('Cancel')!.click();
      expect(value.value).toBe('');
      expect(dialog()).toBeNull();
      expect(onDone).toHaveBeenCalledTimes(1);
      expect(onDone).toHaveBeenCalledWith(false);
      open(client);
      expect(field('name').value).toBe('');
      expect(rows('headers')).toHaveLength(0);
    });
  });
});

describe('the Details page', () => {
  it('has "+ Add server" in the summary bar, which opens the dialog with that CLI ticked; Cancel reloads nothing', async () => {
    const client = pageClient();
    const root = await page(client, 'mcp-codex');
    const add = button('+ Add server', root.querySelector('.int-mcp__bar')!)!;
    add.focus();
    add.click();
    expect(ALL.map((provider) => cli(provider).checked)).toEqual([false, true, false]);
    expect(cliLabel('antigravity').textContent).toContain('Not signed in');
    button('Cancel')!.click();
    await settle();
    expect(client.mcp).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(add);
  });

  it('reads the lists again after an install, and keeps the focus on "+ Add server"', async () => {
    const client = pageClient();
    const root = await page(client, 'mcp-codex');
    const add = button('+ Add server', root.querySelector('.int-mcp__bar')!)!;
    add.focus();
    add.click();
    await fillValid();
    install().click();
    await settle();
    button('Close')!.click();
    await settle();
    expect(client.mcp).toHaveBeenCalledTimes(2);
    expect(document.activeElement).toBe(button('+ Add server', root.querySelector('.int-mcp__bar')!));
  });
});

// ---- The Details rows: what Orqestria installed, Remove and Tools ----

const DESCRIPTION = 'Up-to-date code docs for any library';
const installRow = (over: Partial<McpInstall> = {}): McpInstall => ({
  id: 'i1', provider: 'codex', name: 'context7', scope: null, projectId: null, description: DESCRIPTION, source: 'registry',
  registryId: 'io.github.upstash/context7', installedBy: 'me', installedAt: '2026-10-19T10:00:00.000Z', ...over,
});
const serverRow = (name: string, over: Partial<McpServerRow> = {}): McpServerRow => ({ name, kind: 'own', transport: 'http', host: 'mcp.example', status: 'on', inProject: 'all', ...over });
/** A Details page whose CLI lists `servers()` (read on every call, so a removal can change it) and whose installs are `installs()`. */
function detailsClient(provider: ProviderId, servers: () => McpServerRow[], installs: () => McpInstall[], over: Record<string, unknown> = {}) {
  return pageClient({
    mcp: vi.fn(async () => ({
      snapshots: { 'claude-code': snapOf('claude-code'), codex: snapOf('codex'), antigravity: snapOf('antigravity'), [provider]: { ...snapOf(provider), servers: servers() } },
      assignments: [],
    })),
    mcpInstalls: vi.fn(async () => installs()),
    ...over,
  });
}
const pageOf = (provider: ProviderId) => (provider === 'claude-code' ? 'mcp-claude-code' : `mcp-${provider}`);
const rowOf = (root: HTMLElement, name: string) => [...root.querySelectorAll<HTMLElement>('tbody tr')].find((tr) => tr.querySelector('.int-mcp__name')?.textContent === name);
const actionsOf = (root: HTMLElement, name: string) => rowOf(root, name)!.querySelector<HTMLElement>('td.int-mcpi-row__actions')!;
const confirmDialog = () => document.querySelector<HTMLDialogElement>('dialog.delete-confirm-overlay');
const addServerButton = (root: HTMLElement) => button('+ Add server', root.querySelector('.int-mcp__bar')!)!;

describe('the Details rows', () => {
  it('marks a server Orqestria installed with its description, "installed from Orqestria" and Remove next to Tools', async () => {
    const installs = [installRow(), installRow({ id: 'i2', provider: 'claude-code', name: 'freshdesk' })];
    const root = await page(detailsClient('codex', () => [serverRow('context7'), serverRow('freshdesk')], () => installs), 'mcp-codex');
    const mine = rowOf(root, 'context7')!;
    expect(mine.querySelector('.int-mcpi-mark')!.textContent).toBe('installed from Orqestria');
    expect(mine.querySelector('.int-mcpi-row__description')!.textContent).toBe(DESCRIPTION);
    expect([...actionsOf(root, 'context7').querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Tools', 'Remove']);
    expect(button('Remove', mine)!.classList.contains('int-mcpi-row__remove')).toBe(true);
    expect(button('Tools', mine)!.getAttribute('aria-label')).toBe('Tools of context7');
    expect(button('Remove', mine)!.getAttribute('aria-label')).toBe('Remove context7');
    // Installed into another CLI: here it is the person's own server, which Orqestria does not remove.
    const theirs = rowOf(root, 'freshdesk')!;
    expect(theirs.querySelector('.int-mcpi-mark')).toBeNull();
    expect(theirs.textContent).not.toContain(DESCRIPTION);
    expect([...actionsOf(root, 'freshdesk').querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Tools']);
    // The actions have a column of their own, named for screen readers.
    expect([...root.querySelectorAll('thead th')].map((th) => th.textContent)).toEqual(['Server', 'Connected', 'In this project', 'Agents', 'Actions']);
    expect(root.querySelector('thead th:last-child .visually-hidden')!.textContent).toBe('Actions');
    expect(root.querySelector('table.int-mcp__table--actions')).not.toBeNull();
  });

  it("gives only the table of the person's own servers an actions column", async () => {
    const servers = [serverRow('claude.ai Gmail', { kind: 'connector' }), serverRow('plugin:data:hex', { kind: 'plugin' }), serverRow('mine', { scope: 'user' })];
    const root = await page(detailsClient('claude-code', () => servers, () => []), 'mcp-claude-code');
    const tables = [...root.querySelectorAll<HTMLTableElement>('table.int-mcp__table')];
    expect(tables.map((table) => [...table.querySelectorAll('thead th')].length)).toEqual([4, 4, 5]);
    expect(tables.map((table) => table.classList.contains('int-mcp__table--actions'))).toEqual([false, false, true]);
    expect(rowOf(root, 'claude.ai Gmail')!.querySelector('td.int-mcpi-row__actions')).toBeNull();
    expect(button('Tools', rowOf(root, 'mine')!)).toBeDefined();
  });

  it('marks a Claude Code local-scope install only in its own project, and shows no description it does not have', async () => {
    const servers = [serverRow('mine', { scope: 'local', inProject: 'this' }), serverRow('elsewhere', { scope: 'local', inProject: 'this' })];
    const installs = [
      installRow({ id: 'a', provider: 'claude-code', name: 'mine', scope: 'local', projectId: 'p1', description: null }),
      installRow({ id: 'b', provider: 'claude-code', name: 'elsewhere', scope: 'local', projectId: 'p2' }),
    ];
    const root = await page(detailsClient('claude-code', () => servers, () => installs), 'mcp-claude-code');
    expect(rowOf(root, 'mine')!.querySelector('.int-mcpi-mark')).not.toBeNull();
    expect(rowOf(root, 'mine')!.querySelector('.int-mcpi-row__description')).toBeNull();
    expect(rowOf(root, 'elsewhere')!.querySelector('.int-mcpi-mark')).toBeNull();
    expect(button('Remove', rowOf(root, 'elsewhere')!)).toBeUndefined();
  });

  it("marks a Claude Code server only when the scope Claude Code shows is the one Orqestria installed it in", async () => {
    // Claude Code shows a name once, with the scope that wins (local, then project, then user).
    const servers = [serverRow('shadowed', { scope: 'local', inProject: 'this' }), serverRow('repo', { scope: 'project' }), serverRow('shared', { scope: 'user' })];
    const installs = [
      installRow({ id: 'u1', provider: 'claude-code', name: 'shadowed', scope: 'user' }),
      installRow({ id: 'u2', provider: 'claude-code', name: 'repo', scope: 'user' }),
      installRow({ id: 'u3', provider: 'claude-code', name: 'shared', scope: 'user' }),
    ];
    const root = await page(detailsClient('claude-code', () => servers, () => installs), 'mcp-claude-code');
    for (const name of ['shadowed', 'repo']) {
      expect(rowOf(root, name)!.querySelector('.int-mcpi-mark'), name).toBeNull();
      expect(button('Remove', rowOf(root, name)!), name).toBeUndefined();
      expect(button('Tools', rowOf(root, name)!), name).toBeDefined();
    }
    expect(rowOf(root, 'shared')!.querySelector('.int-mcpi-mark')).not.toBeNull();
    expect(button('Remove', rowOf(root, 'shared')!)).toBeDefined();
  });

  it("offers Tools on the person's own servers whose name the tool routes take, and says why not for another name", async () => {
    const servers = [
      serverRow('claude.ai Gmail', { kind: 'connector' }), serverRow('plugin:data:hex', { kind: 'plugin' }),
      serverRow('good_name-1', { scope: 'user' }), serverRow('dotted.name', { scope: 'user' }), serverRow('-leading', { scope: 'user' }),
      serverRow(`x${'y'.repeat(64)}`, { scope: 'user' }), serverRow(`x${'y'.repeat(63)}`, { scope: 'user' }),
    ];
    const root = await page(detailsClient('claude-code', () => servers, () => []), 'mcp-claude-code');
    expect(button('Tools', rowOf(root, 'good_name-1')!)).toBeDefined();
    // Connectors and plugin servers are not the person's: no actions at all.
    for (const name of ['claude.ai Gmail', 'plugin:data:hex']) expect(rowOf(root, name)!.querySelector('td.int-mcpi-row__actions'), name).toBeNull();
    // 64 characters is the most a name can have.
    expect(button('Tools', rowOf(root, `x${'y'.repeat(63)}`)!)).toBeDefined();
    for (const name of ['dotted.name', '-leading', `x${'y'.repeat(64)}`]) {
      expect(button('Tools', rowOf(root, name)!), name).toBeUndefined();
      expect(actionsOf(root, name).textContent, name).toBe('No tool policy for this name: a name takes letters, digits, - and _ (up to 64), and cannot start with -');
    }
  });

  it('still lists the servers, with Tools and no marks and no word, for a runtime that has no installs (404)', async () => {
    const client = detailsClient('codex', () => [serverRow('context7')], () => [], { mcpInstalls: async () => { throw new ApiError(404, 'not_found', 'Not found', undefined); } });
    const root = await page(client, 'mcp-codex');
    expect(rowOf(root, 'context7')!.querySelector('.int-mcpi-mark')).toBeNull();
    expect([...actionsOf(root, 'context7').querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Tools']);
    expect(root.querySelector('.int-mcpi-row__installs-error')!.textContent).toBe('');
  });

  it('says so when the installs could not be read for another reason, and marks nothing', async () => {
    const client = detailsClient('codex', () => [serverRow('context7')], () => [], { mcpInstalls: async () => { throw new ApiError(500, 'internal', 'Disk full', undefined); } });
    const root = await page(client, 'mcp-codex');
    const note = root.querySelector('.int-mcpi-row__installs-error')!;
    expect(note.textContent).toBe('Could not read the servers installed from Orqestria (Disk full), so they are not marked here and cannot be removed');
    expect(note.getAttribute('role')).toBe('alert');
    expect(rowOf(root, 'context7')!.querySelector('.int-mcpi-mark')).toBeNull();
    expect([...actionsOf(root, 'context7').querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Tools']);
  });

  it('asks before it removes, then removes through the client, reads the lists again and puts the focus on "+ Add server"', async () => {
    let servers = [serverRow('context7'), serverRow('freshdesk')];
    let installs = [installRow()];
    const removeMcpInstall = vi.fn(async (): Promise<McpInstallResult> => {
      servers = servers.filter((server) => server.name !== 'context7');
      installs = [];
      return { provider: 'codex', outcome: 'removed' };
    });
    const client = detailsClient('codex', () => servers, () => installs, { removeMcpInstall });
    const root = await page(client, 'mcp-codex');
    const remove = button('Remove', rowOf(root, 'context7')!)!;
    remove.focus();
    remove.click();
    const confirm = confirmDialog()!;
    expect(confirm.querySelector('h2')!.textContent).toBe('Remove context7 from Codex?');
    expect(confirm.querySelector('.dc-body')!.textContent).toBe("Orqestria runs Codex's own remove command. The server's tool policy and its agent assignments are removed too.");
    expect(removeMcpInstall).not.toHaveBeenCalled();
    button('Remove', confirm)!.click();
    await settle();
    expect(removeMcpInstall).toHaveBeenCalledTimes(1);
    expect(removeMcpInstall).toHaveBeenCalledWith('p1', 'i1');
    expect(client.mcp).toHaveBeenCalledTimes(2);
    expect(client.mcpInstalls).toHaveBeenCalledTimes(2);
    expect(rowOf(root, 'context7')).toBeUndefined();
    expect(rowOf(root, 'freshdesk')).toBeDefined();
    // The notice waits for the confirmation to close: while it is open, the page is not read out.
    expect(confirmDialog()).not.toBeNull();
    expect(root.querySelector('.int-mcpi-row__notice')!.textContent).toBe('');
    // The row is gone: once the confirmation has closed, the notice says so and the focus is on "+ Add server".
    await settle();
    expect(confirmDialog()).toBeNull();
    expect(root.querySelector('.int-mcpi-row__notice')!.textContent).toBe('Removed context7 from Codex.');
    expect(root.querySelector('.int-mcpi-row__notice')!.getAttribute('role')).toBe('status');
    expect(document.activeElement).toBe(addServerButton(root));
  });

  it('clears the notice when another removal starts and when the list is refreshed', async () => {
    let servers = [serverRow('context7'), serverRow('docs')];
    let installs = [installRow(), installRow({ id: 'i2', name: 'docs' })];
    const removeMcpInstall = vi.fn(async (_projectId: string, id: string): Promise<McpInstallResult> => {
      const gone = installs.find((other) => other.id === id)!.name;
      servers = servers.filter((server) => server.name !== gone);
      installs = installs.filter((other) => other.id !== id);
      return { provider: 'codex', outcome: 'removed' };
    });
    const refreshMcp = vi.fn(async () => ({ ...snapOf('codex'), servers }));
    const root = await page(detailsClient('codex', () => servers, () => installs, { removeMcpInstall, refreshMcp }), 'mcp-codex');
    const notice = () => root.querySelector('.int-mcpi-row__notice')!.textContent;
    button('Remove', rowOf(root, 'context7')!)!.click();
    button('Remove', confirmDialog()!)!.click();
    await settle();
    await settle();
    expect(notice()).toBe('Removed context7 from Codex.');
    button('Remove', rowOf(root, 'docs')!)!.click();
    expect(notice()).toBe('');
    button('Remove', confirmDialog()!)!.click();
    await settle();
    await settle();
    expect(notice()).toBe('Removed docs from Codex.');
    button('Refresh', root.querySelector('.int-mcp__bar')!)!.click();
    await settle();
    expect(notice()).toBe('');
  });

  it('leaves the focus where the person put it once a removal is done', async () => {
    let servers = [serverRow('context7')];
    let answer!: () => void;
    let reads = 0;
    const mcp = vi.fn(async () => {
      // The second read (after the removal) answers only when the test says so.
      if (++reads > 1) await new Promise<void>((resolve) => { answer = resolve; });
      return { snapshots: { 'claude-code': snapOf('claude-code'), codex: { ...snapOf('codex'), servers }, antigravity: snapOf('antigravity') }, assignments: [] };
    });
    const removeMcpInstall = vi.fn(async (): Promise<McpInstallResult> => {
      servers = [];
      return { provider: 'codex', outcome: 'removed' };
    });
    const root = await page(detailsClient('codex', () => servers, () => [installRow()], { mcp, removeMcpInstall }), 'mcp-codex');
    const elsewhere = document.body.appendChild(document.createElement('button'));
    button('Remove', rowOf(root, 'context7')!)!.click();
    button('Remove', confirmDialog()!)!.click();
    await settle();
    await settle();
    expect(document.activeElement).toBe(addServerButton(root));
    // The person moves on while the lists are read again: the answer does not pull the focus back.
    elsewhere.focus();
    answer();
    await settle();
    expect(rowOf(root, 'context7')).toBeUndefined();
    expect(document.activeElement).toBe(elsewhere);
  });

  it('does not take the focus from outside the page when the confirmation closes', async () => {
    const removeMcpInstall = vi.fn(async (): Promise<McpInstallResult> => ({ provider: 'codex', outcome: 'removed' }));
    const root = await page(detailsClient('codex', () => [], () => [installRow()], { removeMcpInstall, mcp: vi.fn(async () => ({ snapshots: { 'claude-code': snapOf('claude-code'), codex: { ...snapOf('codex'), servers: [serverRow('context7')] }, antigravity: snapOf('antigravity') }, assignments: [] })) }), 'mcp-codex');
    const elsewhere = document.body.appendChild(document.createElement('button'));
    button('Remove', rowOf(root, 'context7')!)!.click();
    button('Remove', confirmDialog()!)!.click();
    await settle();
    elsewhere.focus();
    await settle();
    expect(confirmDialog()).toBeNull();
    expect(document.activeElement).toBe(elsewhere);
  });

  it("shows the note a 'removed' answer carries, as it came", async () => {
    const note = "Antigravity's settings could not be changed, so these grants are still there: mcp(context7/*)";
    let servers = [serverRow('context7')];
    const removeMcpInstall = vi.fn(async (): Promise<McpInstallResult> => {
      servers = [];
      return { provider: 'antigravity', outcome: 'removed', reason: note };
    });
    const root = await page(detailsClient('antigravity', () => servers, () => [installRow({ provider: 'antigravity' })], { removeMcpInstall }), 'mcp-antigravity');
    button('Remove', rowOf(root, 'context7')!)!.click();
    button('Remove', confirmDialog()!)!.click();
    await settle();
    await settle();
    expect(root.querySelector('.int-mcpi-row__notice')!.textContent).toBe(`Removed context7 from Antigravity. ${note}`);
  });

  it('keeps the row and says why in the confirmation when the CLI could not remove it, and it can be tried again', async () => {
    const removeMcpInstall = vi.fn(async (): Promise<McpInstallResult> => ({ provider: 'codex', outcome: 'failed', reason: 'codex mcp remove exited with 1' }));
    const client = detailsClient('codex', () => [serverRow('context7')], () => [installRow()], { removeMcpInstall });
    const root = await page(client, 'mcp-codex');
    button('Remove', rowOf(root, 'context7')!)!.click();
    button('Remove', confirmDialog()!)!.click();
    await settle();
    expect(confirmDialog()!.querySelector('.dc-error')!.textContent).toBe('codex mcp remove exited with 1');
    expect(button('Remove', confirmDialog()!)!.disabled).toBe(false);
    button('Remove', confirmDialog()!)!.click();
    await settle();
    expect(removeMcpInstall).toHaveBeenCalledTimes(2);
    button('Cancel', confirmDialog()!)!.click();
    await settle();
    await settle();
    expect(confirmDialog()).toBeNull();
    expect(client.mcp).toHaveBeenCalledTimes(1);
    expect(button('Remove', rowOf(root, 'context7')!)!.disabled).toBe(false);
    expect(root.querySelector('.int-mcpi-row__notice')!.textContent).toBe('');
  });

  it('takes away the mark and Remove of a removed server even when the lists cannot be read again', async () => {
    const broken = new ApiError(500, 'internal', 'Disk full', undefined);
    let reads = 0;
    const mcp = vi.fn(async () => {
      if (++reads > 1) throw broken;
      return { snapshots: { 'claude-code': snapOf('claude-code'), codex: { ...snapOf('codex'), servers: [serverRow('context7')] }, antigravity: snapOf('antigravity') }, assignments: [] };
    });
    let installReads = 0;
    const mcpInstalls = vi.fn(async () => {
      if (++installReads > 1) throw broken;
      return [installRow()];
    });
    const removeMcpInstall = vi.fn(async (): Promise<McpInstallResult> => ({ provider: 'codex', outcome: 'removed' }));
    const root = await page(detailsClient('codex', () => [], () => [], { mcp, mcpInstalls, removeMcpInstall }), 'mcp-codex');
    expect(rowOf(root, 'context7')!.querySelector('.int-mcpi-mark')).not.toBeNull();
    button('Remove', rowOf(root, 'context7')!)!.click();
    button('Remove', confirmDialog()!)!.click();
    await settle();
    await settle();
    expect(mcp).toHaveBeenCalledTimes(2);
    expect(root.querySelector('.int-mcp__error')!.textContent).toBe('Disk full');
    expect(root.querySelector('.int-mcpi-row__notice')!.textContent).toBe('Removed context7 from Codex.');
    // The CLI's row stays until it is listed again, but it is no longer Orqestria's to remove.
    expect(rowOf(root, 'context7')!.querySelector('.int-mcpi-mark')).toBeNull();
    expect(button('Remove', rowOf(root, 'context7')!)).toBeUndefined();
  });

  it('shows the message of a removal the runtime refused, in the confirmation', async () => {
    const removeMcpInstall = vi.fn(async () => { throw new ApiError(404, 'not_found', 'That install is not known', undefined); });
    const root = await page(detailsClient('codex', () => [serverRow('context7')], () => [installRow()], { removeMcpInstall }), 'mcp-codex');
    button('Remove', rowOf(root, 'context7')!)!.click();
    button('Remove', confirmDialog()!)!.click();
    await settle();
    expect(confirmDialog()!.querySelector('.dc-error')!.textContent).toBe('That install is not known');
    expect(rowOf(root, 'context7')).toBeDefined();
  });

  it('marks a server installed from "+ Add server" once the lists are read again', async () => {
    let servers: McpServerRow[] = [];
    let installs: McpInstall[] = [];
    const installMcp = vi.fn(async (_projectId: string, input: McpInstallInput): Promise<McpInstallResult[]> => {
      servers = [serverRow('context7')];
      installs = [installRow()];
      return input.providers.map((provider) => ({ provider, outcome: 'installed' }));
    });
    const root = await page(detailsClient('codex', () => servers, () => installs, { installMcp }), 'mcp-codex');
    addServerButton(root).click();
    await fillValid();
    install().click();
    await settle();
    button('Close')!.click();
    await settle();
    expect(rowOf(root, 'context7')!.querySelector('.int-mcpi-mark')!.textContent).toBe('installed from Orqestria');
    expect(button('Remove', rowOf(root, 'context7')!)).toBeDefined();
  });

  it('removes nothing when the person cancels', async () => {
    const removeMcpInstall = vi.fn();
    const root = await page(detailsClient('codex', () => [serverRow('context7')], () => [installRow()], { removeMcpInstall }), 'mcp-codex');
    button('Remove', rowOf(root, 'context7')!)!.click();
    button('Cancel', confirmDialog()!)!.click();
    await settle();
    await settle();
    expect(removeMcpInstall).not.toHaveBeenCalled();
    expect(rowOf(root, 'context7')).toBeDefined();
  });
});

// ---- The Tools dialog ----

const tool = (name: string, readOnly: boolean | null, description = ''): McpListedTool => ({ name, description, readOnly });
const TOOLS = [tool('list_models', true, 'List the video and image models'), tool('generate_video', false, 'Generate a video from a prompt (uses credits)'), tool('delete_project', null)];
const policyOf = (over: Partial<McpToolPolicy> = {}): McpToolPolicy => ({ provider: 'codex', serverName: 'context7', projectId: null, mode: 'all', allowed: [], tools: [], listedAt: null, ...over });
const listedPolicy = (over: Partial<McpToolPolicy> = {}) => policyOf({ tools: TOOLS, listedAt: new Date(Date.now() - 120_000).toISOString(), ...over });
const viewOf = (policy: McpToolPolicy | null, over: Partial<McpToolPolicyView> = {}): McpToolPolicyView => ({ policy, installed: true, ownGrantWider: false, ...over });

/** The tool routes: GET answers `view`, Load answers `loaded`, and Save keeps what it got on the listed policy. */
function toolsClient(view: McpToolPolicyView, over: Record<string, unknown> = {}) {
  let current = view;
  return {
    mcpToolPolicy: vi.fn(async () => current),
    loadMcpTools: vi.fn(async (): Promise<McpToolPolicyView | { error: McpLoadToolsError }> => {
      current = viewOf(listedPolicy({ mode: current.policy?.mode ?? 'all', allowed: current.policy?.allowed ?? [] }), { installed: current.installed });
      return current;
    }),
    saveMcpToolPolicy: vi.fn(async (_projectId: string, _provider: ProviderId, _server: string, input: { mode: McpToolMode; allowed?: string[] }) => {
      current = viewOf({ ...current.policy!, mode: input.mode, allowed: input.allowed ?? [] }, { installed: current.installed });
      return current;
    }),
    ...over,
  };
}
type ToolsClient = ReturnType<typeof toolsClient>;

const toolsDialog = () => document.querySelector<HTMLDialogElement>('dialog.int-mcpi-tools');
const tools = () => toolsDialog()!;
const mode = (value: McpToolMode) => tools().querySelector<HTMLInputElement>(`input.int-mcpi-tools__mode[value="${value}"]`)!;
const toolRow = (name: string) => tools().querySelector<HTMLElement>(`tr[data-tool="${name}"]`)!;
const allowSwitch = (name: string) => toolRow(name).querySelector<HTMLInputElement>('input.int-mcpi-tools__allow')!;
const switches = () => [...tools().querySelectorAll<HTMLInputElement>('input.int-mcpi-tools__allow')].map((input) => [input.checked, input.disabled]);
const notes = () => [...tools().querySelectorAll('.int-mcpi-tools__note')].map((note) => note.textContent);
const why = () => tools().querySelector('.int-mcpi-tools__why')!.textContent;
const toolsError = () => tools().querySelector('.int-mcpi-tools__error')!.textContent;
const toolsStatus = () => tools().querySelector('.int-mcpi-tools__status')!.textContent;
const alertBox = () => tools().querySelector<HTMLElement>('.int-mcpi-tools__alert')!;
const FOOTNOTE = 'Each agent run can use only the tools allowed here. Claude Code and Codex apply this rule separately to each run. For Antigravity, Orqestria saves the matching permissions in Antigravity.';

async function openTools(client: ToolsClient, over: Partial<Parameters<typeof openToolsDialog>[0]> = {}) {
  openToolsDialog({ client: client as unknown as OrqestriaClient, projectId: 'p1', provider: 'codex', server: 'context7', ...over });
  await settle();
}

describe('the Tools dialog', () => {
  it('opens from Tools on the row, with the focus inside, and gives the focus back to Tools when it closes', async () => {
    const client = { ...detailsClient('codex', () => [serverRow('context7')], () => [installRow()]), ...toolsClient(viewOf(listedPolicy())) };
    const root = await page(client, 'mcp-codex');
    const open = button('Tools', rowOf(root, 'context7')!)!;
    open.focus();
    open.click();
    await settle();
    expect(client.mcpToolPolicy).toHaveBeenCalledWith('p1', 'codex', 'context7');
    expect(tools().querySelector('h2')!.textContent).toBe('Tools of context7 (Codex)');
    expect(tools().contains(document.activeElement)).toBe(true);
    button('Cancel', tools())!.click();
    expect(toolsDialog()).toBeNull();
    expect(document.activeElement).toBe(open);
  });

  it('offers Load tools when nothing was listed, with Read-only tools and Choose off, and lists the tools on Load', async () => {
    let answer!: (view: McpToolPolicyView) => void;
    const loadMcpTools = vi.fn(() => new Promise<McpToolPolicyView>((resolve) => { answer = resolve; }));
    const client = toolsClient(viewOf(null), { loadMcpTools });
    await openTools(client);
    expect(mode('all').checked).toBe(true);
    expect([mode('all').disabled, mode('read_only').disabled, mode('choose').disabled]).toEqual([false, true, true]);
    expect(why()).toBe('No tools listed yet. Load the tools to pick Read-only tools or Choose.');
    expect(tools().querySelector('tbody')).toBeNull();
    expect(tools().querySelector('.int-mcpi-tools__listed')!.textContent).toBe('');
    expect(button('Save', tools())!.disabled).toBe(true);

    const load = button('Load tools', tools())!;
    load.click();
    await settle();
    expect(loadMcpTools).toHaveBeenCalledWith('p1', 'codex', 'context7');
    // Busy while it lists: the button is off and says nothing new until the answer.
    expect(load.disabled).toBe(true);
    expect(toolsStatus()).toBe('Listing the tools… This can take up to a minute.');
    expect(tools().querySelector('.int-mcpi-tools__body')!.getAttribute('aria-busy')).toBe('true');
    answer(viewOf(listedPolicy()));
    await settle();
    expect(toolsStatus()).toBe('');
    expect(load.disabled).toBe(false);
    expect(load.textContent).toBe('Load again');
    expect(tools().querySelector('.int-mcpi-tools__listed')!.textContent).toBe('Listed 2 min ago');
    expect([mode('all').disabled, mode('read_only').disabled, mode('choose').disabled]).toEqual([false, false, false]);
    expect([...tools().querySelectorAll('thead th')].map((th) => th.textContent)).toEqual(['Tool', 'Read-only', 'Allowed']);
    expect(toolRow('list_models').textContent).toContain('List the video and image models');
    expect([...tools().querySelectorAll('tbody tr')].map((tr) => tr.querySelectorAll('td')[1]!.textContent)).toEqual(['yes', 'no', 'unknown']);
    expect(allowSwitch('list_models').getAttribute('role')).toBe('switch');
    expect(allowSwitch('list_models').getAttribute('aria-label')).toBe('Allow list_models');
    expect(why()).toBe('');
  });

  it('shows every tool allowed and fixed in All tools, and only the read-only ones in Read-only tools', async () => {
    const client = toolsClient(viewOf(listedPolicy()));
    await openTools(client);
    expect(switches()).toEqual([[true, true], [true, true], [true, true]]);
    choose(mode('read_only'));
    expect(switches()).toEqual([[true, true], [false, true], [false, true]]);
    expect(button('Save', tools())!.disabled).toBe(false);
    button('Save', tools())!.click();
    await settle();
    expect(client.saveMcpToolPolicy).toHaveBeenCalledWith('p1', 'codex', 'context7', { mode: 'read_only' });
  });

  it('saves Choose with exactly the tools switched on, only once something changed, then says Saved', async () => {
    const client = toolsClient(viewOf(listedPolicy()));
    await openTools(client);
    const save = button('Save', tools())!;
    expect(save.disabled).toBe(true);
    // Choose starts from what the mode before allowed, and every switch can be changed.
    choose(mode('choose'));
    expect(switches()).toEqual([[true, false], [true, false], [true, false]]);
    choose(allowSwitch('delete_project'), false);
    expect(save.disabled).toBe(false);
    save.click();
    await settle();
    expect(client.saveMcpToolPolicy).toHaveBeenCalledTimes(1);
    expect(client.saveMcpToolPolicy).toHaveBeenCalledWith('p1', 'codex', 'context7', { mode: 'choose', allowed: ['list_models', 'generate_video'] });
    expect(toolsStatus()).toBe('Saved');
    expect(save.disabled).toBe(true);
    expect(button('Close', tools())).toBeDefined();
    expect(document.activeElement).toBe(button('Close', tools()));
    // Switching back to what is saved leaves nothing to save.
    choose(allowSwitch('delete_project'));
    expect(save.disabled).toBe(false);
    expect(toolsStatus()).toBe('');
    choose(allowSwitch('delete_project'), false);
    expect(save.disabled).toBe(true);
  });

  it('opens a saved Choose with its switches, and can allow no tool at all', async () => {
    const client = toolsClient(viewOf(listedPolicy({ mode: 'choose', allowed: ['generate_video', 'gone_tool'] })));
    await openTools(client);
    expect(mode('choose').checked).toBe(true);
    expect(switches()).toEqual([[false, false], [true, false], [false, false]]);
    choose(allowSwitch('generate_video'), false);
    button('Save', tools())!.click();
    await settle();
    expect(client.saveMcpToolPolicy).toHaveBeenCalledWith('p1', 'codex', 'context7', { mode: 'choose', allowed: [] });
  });

  it('turns Read-only tools off when no tool says it is read-only, and says why', async () => {
    const unknown = toolsClient(viewOf(listedPolicy({ tools: [tool('a', null), tool('b', null)] })));
    await openTools(unknown);
    expect(mode('read_only').disabled).toBe(true);
    expect(mode('choose').disabled).toBe(false);
    expect(why()).toBe('None of these tools says whether it is read-only, so Read-only tools is not available');
    button('Cancel', tools())!.click();

    await openTools(toolsClient(viewOf(listedPolicy({ tools: [tool('a', false), tool('b', null)] }))));
    expect(mode('read_only').disabled).toBe(true);
    expect(why()).toBe('None of these tools is marked read-only, so Read-only tools is not available');
    button('Cancel', tools())!.click();

    await openTools(toolsClient(viewOf(listedPolicy({ tools: [] }))));
    expect(mode('read_only').disabled).toBe(true);
    expect(mode('choose').disabled).toBe(false);
    expect(tools().querySelector('.int-mcpi-tools__empty')!.textContent).toBe('The server lists no tools');
  });

  it("gives the same reason for a server's own listing whose tools carry no read-only hint", async () => {
    // What the runtime's MCP client lists for tools without annotations.readOnlyHint: descriptions, no flag.
    const sdk = [tool('search_docs', null, 'Search the library docs'), tool('resolve_library_id', null, 'Find the id of a library')];
    await openTools(toolsClient(viewOf(listedPolicy({ tools: sdk }))));
    expect(mode('read_only').disabled).toBe(true);
    expect(why()).toBe('None of these tools says whether it is read-only, so Read-only tools is not available');
    expect(why()).not.toContain('Claude Code');
  });

  it('uses radio buttons in one group for the modes, so the arrow keys move between them', async () => {
    await openTools(toolsClient(viewOf(listedPolicy())));
    const group = tools().querySelector('[role="radiogroup"]')!;
    expect(group.getAttribute('aria-label')).toBe('Which tools agents may use');
    const radios = [...group.querySelectorAll<HTMLInputElement>('input')];
    expect(radios.map((radio) => [radio.type, radio.value])).toEqual([['radio', 'all'], ['radio', 'read_only'], ['radio', 'choose']]);
    expect(new Set(radios.map((radio) => radio.name)).size).toBe(1);
    expect([...group.querySelectorAll('label')].map((label) => label.textContent)).toEqual(['All tools', 'Tools that only view information', 'Choose']);
  });

  it.each([
    ['timeout', 'it did not answer within 20 seconds'],
    ['auth', 'it needs a sign-in Orqestria does not hold'],
    ['failed', 'it did not start or answered wrongly'],
    ['not_supported', "Orqestria cannot read this server's definition"],
    ['not_approved', 'approve this .mcp.json server in Claude Code for this repository first'],
  ] as const)('says why the tools could not be listed (%s), and keeps only All tools', async (code, reason) => {
    const client = toolsClient(viewOf(null), { loadMcpTools: vi.fn(async () => ({ error: code })) });
    await openTools(client);
    button('Load tools', tools())!.click();
    await settle();
    const sentence = `Could not list this server's tools (${reason}); only All tools is available`;
    expect(notes()).toContain(sentence);
    // Read out as it comes: the sentence is in a live region that was there before.
    expect(alertBox().getAttribute('role')).toBe('alert');
    expect(alertBox().textContent).toBe(sentence);
    expect([mode('all').disabled, mode('read_only').disabled, mode('choose').disabled]).toEqual([false, true, true]);
    expect(button('Load tools', tools())!.disabled).toBe(false);
  });

  it('says a server switched off in its CLI has to be switched on there to be listed', async () => {
    const client = toolsClient(viewOf(null), { loadMcpTools: vi.fn(async () => ({ error: 'switched_off' as const })) });
    await openTools(client);
    button('Load tools', tools())!.click();
    await settle();
    const sentence = 'This server is turned off in Codex; turn it on there first, then load its tools here.';
    expect(notes()).toContain(sentence);
    expect(alertBox().textContent).toBe(sentence);
    expect([mode('all').disabled, mode('read_only').disabled, mode('choose').disabled]).toEqual([false, true, true]);
  });

  it('keeps the earlier listing when listing again fails, and says so', async () => {
    const loadMcpTools = vi.fn(async (): Promise<McpToolPolicyView | { error: McpLoadToolsError }> => ({ error: 'timeout' }));
    const client = toolsClient(viewOf(listedPolicy({ mode: 'choose', allowed: ['list_models'] })), { loadMcpTools });
    await openTools(client);
    button('Load again', tools())!.click();
    await settle();
    const sentence = "Could not list this server's tools again (it did not answer within 20 seconds); the tools listed before stay";
    expect(notes()).toContain(sentence);
    expect(alertBox().textContent).toBe(sentence);
    expect(mode('choose').checked).toBe(true);
    expect(mode('choose').disabled).toBe(false);
    expect(switches()).toEqual([[true, false], [false, false], [false, false]]);
    // Drawing again (a switch, another mode) leaves the sentence in place, so it is not read out again.
    const shown = alertBox().firstElementChild;
    choose(allowSwitch('generate_video'));
    choose(mode('all'));
    expect(alertBox().firstElementChild).toBe(shown);
    // A listing that works takes it away.
    loadMcpTools.mockImplementation(async () => viewOf(listedPolicy()));
    button('Load again', tools())!.click();
    await settle();
    expect(alertBox().textContent).toBe('');
  });

  it('shows the message of a listing the runtime refused', async () => {
    const loadMcpTools = vi.fn(async () => { throw new ApiError(500, 'internal', "Antigravity's settings file is not valid JSON", undefined); });
    await openTools(toolsClient(viewOf(null), { loadMcpTools }));
    button('Load tools', tools())!.click();
    await settle();
    expect(toolsError()).toBe("Antigravity's settings file is not valid JSON");
    expect(tools().querySelector('.int-mcpi-tools__error')!.getAttribute('role')).toBe('alert');
    expect(button('Load tools', tools())!.disabled).toBe(false);
  });

  it('shows the message of a save the runtime refused, stays open and lets the person try again', async () => {
    const saveMcpToolPolicy = vi.fn(async () => { throw new ApiError(400, 'validation_error', 'A chosen tool is no longer listed; load the tools again', undefined); });
    await openTools(toolsClient(viewOf(listedPolicy()), { saveMcpToolPolicy }));
    choose(mode('read_only'));
    button('Save', tools())!.click();
    await settle();
    expect(toolsError()).toBe('A chosen tool is no longer listed; load the tools again');
    expect(toolsDialog()).not.toBeNull();
    expect(toolsStatus()).toBe('');
    expect(button('Save', tools())!.disabled).toBe(false);
    expect(mode('read_only').checked).toBe(true);
  });

  it('shows the message when the policy cannot be read, and can still list the tools', async () => {
    const client = toolsClient(viewOf(null), { mcpToolPolicy: vi.fn(async () => { throw new ApiError(500, 'internal', 'Disk full', undefined); }) });
    await openTools(client);
    expect(toolsError()).toBe('Disk full');
    expect([mode('all').disabled, mode('read_only').disabled, mode('choose').disabled]).toEqual([true, true, true]);
    expect(button('Save', tools())!.disabled).toBe(true);
    button('Load tools', tools())!.click();
    await settle();
    expect(toolsError()).toBe('');
    expect(mode('choose').disabled).toBe(false);
  });

  it("tells about Antigravity's grants: a server made by hand, and one of the person's own grants that allows more", async () => {
    const handMade = toolsClient(viewOf(listedPolicy({ provider: 'antigravity' }), { installed: false }));
    await openTools(handMade, { provider: 'antigravity' });
    expect(tools().querySelector('h2')!.textContent).toBe('Tools of context7 (Antigravity)');
    expect(notes()).toEqual(['Antigravity enforces only the grants you set in Antigravity', FOOTNOTE]);
    button('Cancel', tools())!.click();

    const wider = toolsClient(viewOf(listedPolicy({ provider: 'antigravity', mode: 'read_only' }), { ownGrantWider: true }));
    await openTools(wider, { provider: 'antigravity' });
    expect(notes()).toEqual(['One of your own Antigravity grants allows more than this policy; the policy cannot narrow it', FOOTNOTE]);
    button('Cancel', tools())!.click();

    // Only Antigravity has grants: a hand-made Codex server gets only the footnote.
    await openTools(toolsClient(viewOf(listedPolicy(), { installed: false })));
    expect(notes()).toEqual([FOOTNOTE]);
  });

  it('shows the grant note a save brings back', async () => {
    const saveMcpToolPolicy = vi.fn(async () => viewOf(listedPolicy({ provider: 'antigravity', mode: 'read_only' }), { ownGrantWider: true }));
    await openTools(toolsClient(viewOf(listedPolicy({ provider: 'antigravity' })), { saveMcpToolPolicy }), { provider: 'antigravity' });
    expect(notes()).toEqual([FOOTNOTE]);
    choose(mode('read_only'));
    button('Save', tools())!.click();
    await settle();
    expect(notes()).toEqual(['One of your own Antigravity grants allows more than this policy; the policy cannot narrow it', FOOTNOTE]);
  });

  it('ignores a listing that answers after the dialog closed', async () => {
    let answer!: (view: McpToolPolicyView) => void;
    const loadMcpTools = vi.fn(() => new Promise<McpToolPolicyView>((resolve) => { answer = resolve; }));
    const onClose = vi.fn();
    await openTools(toolsClient(viewOf(null), { loadMcpTools }), { onClose });
    button('Load tools', tools())!.click();
    await settle();
    button('Cancel', tools())!.click();
    expect(toolsDialog()).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);
    answer(viewOf(listedPolicy()));
    await settle();
    expect(toolsDialog()).toBeNull();
    expect(document.querySelector('.int-mcpi-tools__table')).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
