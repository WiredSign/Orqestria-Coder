/**
 * Context7's tile on the Integrations page and its settings page (app/context7Settings.ts): the tile's
 * place and copy, the switch (optimistic, rolled back on an error), the write-only API key, the CLIs it
 * goes to, the Antigravity line, and the background re-check of an Antigravity state that may have
 * changed (C16). The client is a fake: nothing reaches the network and no CLI runs.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { integrationName, renderIntegrationsPage } from '../app/integrations';
import { ApiError, type Context7Input, type Context7View, type McpSnapshot, type McpStatus, type OrqestriaClient, type ProviderId } from '../src/client/api';

const tick = () => new Promise((r) => setTimeout(r, 0));
const KEY = 'ctx7sk-SENTINEL-do-not-show';

const view = (over: Partial<Context7View> = {}): Context7View => ({
  enabled: true,
  providers: { 'claude-code': true, codex: true, antigravity: true },
  hasApiKey: false,
  antigravity: { state: 'ready' },
  ...over,
});

/** A promise the test settles by hand, to look at the page while a save is under way. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const snap = (provider: ProviderId): McpSnapshot => ({ provider, cli: 'ok', checkedAt: new Date().toISOString(), servers: [], error: null });

/** A runtime for the Integrations page: Sentry not set up, every CLI listed already, Images on with Codex ready, and Context7 as `initial`. */
function fakeClient(initial: Context7View, over: Record<string, unknown> = {}) {
  return {
    sentry: vi.fn(async () => ({ integration: null, issues: [] })),
    mcp: vi.fn(async () => ({ snapshots: { 'claude-code': snap('claude-code'), codex: snap('codex'), antigravity: snap('antigravity') }, assignments: [] })),
    team: async () => [],
    mcpInstalls: async () => [],
    context7: vi.fn(async () => initial),
    saveContext7: vi.fn(async (input: Context7Input): Promise<Context7View> => ({
      ...initial,
      ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
      providers: { ...initial.providers, ...input.providers },
      hasApiKey: input.apiKey === undefined ? initial.hasApiKey : input.apiKey !== null,
    })),
    images: async () => ({ enabled: true, state: 'ready' }),
    saveImages: vi.fn(),
    ...over,
  };
}
type FakeClient = ReturnType<typeof fakeClient>;

async function page(client: FakeClient, integration?: string): Promise<HTMLElement> {
  const root = document.body.appendChild(document.createElement('div'));
  await renderIntegrationsPage(root, { client: client as unknown as OrqestriaClient, projectId: 'p1', openWorkItem: () => undefined, ...(integration ? { integration } : {}) });
  return root;
}

const tileOf = (root: ParentNode) => root.querySelector<HTMLElement>('.int-tile[aria-label="Context7"]')!;
const switchOf = (root: ParentNode) => root.querySelector<HTMLInputElement>('input[role="switch"][aria-label="Context7 enabled"]')!;
/** The Antigravity line (tile or settings page), or null when there is none. */
const agyLine = (root: ParentNode): HTMLElement | null => {
  const line = root.querySelector<HTMLElement>('.int-c7__agy');
  return line && line.textContent ? line : null;
};
const keyInput = (root: ParentNode) => root.querySelector<HTMLInputElement>('input.int-c7__key')!;
const tickOf = (root: ParentNode, provider: ProviderId) => root.querySelector<HTMLInputElement>(`input.int-c7__cli[value="${provider}"]`)!;
const buttonOf = (root: ParentNode, text: string) => [...root.querySelectorAll('button')].find((b) => b.textContent?.trim() === text) as HTMLButtonElement | undefined;

function toggle(input: HTMLInputElement): void {
  input.checked = !input.checked;
  input.dispatchEvent(new Event('change', { bubbles: true }));
}
function type(input: HTMLInputElement, value: string): void {
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}
const submit = (root: ParentNode) => root.querySelector<HTMLFormElement>('form.int-c7__form')!.dispatchEvent(new Event('submit', { cancelable: true }));

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('The Context7 tile', () => {
  it('sits right after Sentry, before the Images tile, the CLI tiles and the Add tile', async () => {
    const root = await page(fakeClient(view()));
    expect([...root.querySelectorAll('.int-tile h3')].map((h) => h.textContent)).toEqual(['Sentry', 'Context7', 'DBHub', 'Cloudflare', 'Images', 'Gemini', 'Flow', 'Flow Music', 'Claude Code', 'Codex', 'Antigravity', 'Add MCP server']);
  });

  it('says what it is, that it is on for all agents, whether a key is set, and leads to its settings', async () => {
    const root = await page(fakeClient(view()));
    const tile = tileOf(root);
    expect(tile.querySelector('.int-tile__title span')!.textContent).toBe('Docs for every agent');
    expect(tile.querySelector('.int-tile__description')!.textContent).toBe('Up-to-date docs for any library or API. While it is on, every agent can look them up in every run.');
    const pill = tile.querySelector('.int-tile__status .kb-pill')!;
    expect(pill.textContent).toBe('On for all agents');
    expect(pill.classList.contains('kb-pill--green')).toBe(true);
    expect(tile.textContent).toContain('No API key (lower rate limit)');
    expect(tile.classList.contains('is-inactive')).toBe(false);
    const configure = tile.querySelector<HTMLAnchorElement>('a.int-tile__configure')!;
    expect(configure.getAttribute('href')).toBe('#/integrations/context7');
    expect(configure.textContent).toBe('Configure ›');
    // A white "7" on a dark tile: Context7's own mark is not used.
    const logo = tile.querySelector('.int-tile__logo')!;
    expect(logo.textContent).toBe('7');
    expect(logo.getAttribute('aria-hidden')).toBe('true');
    expect(logo.querySelector('svg')).toBeNull();
    const toggleInput = switchOf(tile);
    expect(toggleInput.checked).toBe(true);
    expect(toggleInput.type).toBe('checkbox');
    // No Antigravity line while it is ready there.
    expect(agyLine(tile)).toBeNull();
  });

  it('shows Off, faded, and that a key is set', async () => {
    const tile = tileOf(await page(fakeClient(view({ enabled: false, hasApiKey: true, antigravity: { state: 'off' } }))));
    const pill = tile.querySelector('.int-tile__status .kb-pill')!;
    expect(pill.textContent).toBe('Off');
    expect(pill.classList.contains('kb-pill--gray')).toBe(true);
    expect(tile.classList.contains('is-inactive')).toBe(true);
    expect(tile.textContent).toContain('API key set');
    expect(tile.textContent).not.toContain('No API key');
    expect(switchOf(tile).checked).toBe(false);
  });

  it('switches Context7 off at once, is busy while the save runs, and keeps it off once the save answers', async () => {
    const answer = deferred<Context7View>();
    const client = fakeClient(view(), { saveContext7: vi.fn(() => answer.promise) });
    const root = await page(client);
    const tile = tileOf(root);
    const input = switchOf(tile);
    // The live line is there before the save, empty while there is nothing to say, so what it says next is announced.
    const live = tile.querySelector<HTMLElement>('[aria-live="polite"]')!;
    expect(live.textContent).toBe('');

    toggle(input);
    expect(client.saveContext7).toHaveBeenCalledWith({ enabled: false });
    expect(input.checked).toBe(false);
    expect(input.disabled).toBe(true);
    // Busy is the switch, not the tile: a live line inside an aria-busy element is not announced until it is done.
    expect(input.getAttribute('aria-busy')).toBe('true');
    expect(tile.hasAttribute('aria-busy')).toBe(false);
    expect(live.closest('[aria-busy="true"]')).toBeNull();
    expect(tile.querySelector('[aria-live="polite"]')).toBe(live);
    expect(live.textContent).toBe('Saving…');

    answer.resolve(view({ enabled: false, antigravity: { state: 'off' } }));
    await tick();
    expect(input.checked).toBe(false);
    expect(input.disabled).toBe(false);
    expect(input.getAttribute('aria-busy')).toBe('false');
    expect(tile.querySelector('[aria-live="polite"]')).toBe(live);
    expect(live.textContent).toBe('');
    expect(tile.querySelector('.int-tile__status .kb-pill')!.textContent).toBe('Off');
    expect(tile.classList.contains('is-inactive')).toBe(true);
    expect(tile.querySelector('[role="alert"]')!.textContent).toBe('');
  });

  it('puts the switch back and says why when the save fails', async () => {
    const client = fakeClient(view(), { saveContext7: vi.fn(async () => { throw new ApiError(500, 'internal', 'The settings could not be saved', undefined); }) });
    const tile = tileOf(await page(client));
    const input = switchOf(tile);

    toggle(input);
    await tick();
    expect(input.checked).toBe(true);
    expect(input.disabled).toBe(false);
    expect(tile.querySelector('[role="alert"]')!.textContent).toBe('The settings could not be saved');
    expect(tile.querySelector('.int-tile__status .kb-pill')!.textContent).toBe('On for all agents');
    expect(tile.classList.contains('is-inactive')).toBe(false);
  });

  it('gives the focus back to the switch once the save is done, as Chromium drops it when the switch is disabled', async () => {
    for (const outcome of ['answers', 'fails'] as const) {
      const answer = deferred<Context7View>();
      const client = fakeClient(view(), { saveContext7: vi.fn(() => answer.promise) });
      const input = switchOf(tileOf(await page(client)));
      input.focus();
      toggle(input);
      expect(input.disabled).toBe(true);
      // What Chromium does with the focus of a control that becomes disabled (happy-dom keeps it): it moves to the body.
      const lost = vi.spyOn(document, 'activeElement', 'get').mockReturnValue(document.body);
      const focus = vi.spyOn(input, 'focus');
      if (outcome === 'answers') answer.resolve(view({ enabled: false, antigravity: { state: 'off' } }));
      else answer.reject(new ApiError(500, 'internal', 'Disk full', undefined));
      await tick();
      expect(focus).toHaveBeenCalledTimes(1);
      // Given back once it is usable again.
      expect(input.disabled).toBe(false);
      lost.mockRestore();
      focus.mockRestore();
      document.body.replaceChildren();
    }
  });

  it('leaves the focus where the person put it during the save', async () => {
    const answer = deferred<Context7View>();
    const client = fakeClient(view(), { saveContext7: vi.fn(() => answer.promise) });
    const root = await page(client);
    const input = switchOf(tileOf(root));
    input.focus();
    toggle(input);
    const elsewhere = root.querySelector<HTMLAnchorElement>('a.int-tile__configure')!;
    elsewhere.focus();
    answer.resolve(view({ enabled: false, antigravity: { state: 'off' } }));
    await tick();
    expect(document.activeElement).toBe(elsewhere);
  });

  it('says no CLI is selected, in gray, while it is on but every CLI is unticked', async () => {
    const none = { 'claude-code': false, codex: false, antigravity: false };
    for (const integration of [undefined, 'context7']) {
      const root = await page(fakeClient(view({ providers: none, antigravity: { state: 'off' } })), integration);
      const pill = (integration ? root : tileOf(root)).querySelector('.kb-pill')!;
      expect(pill.textContent).toBe('No CLI selected');
      expect(pill.classList.contains('kb-pill--gray')).toBe(true);
      root.remove();
    }
    // One CLI ticked is enough for "on".
    const one = tileOf(await page(fakeClient(view({ providers: { ...none, codex: true }, antigravity: { state: 'off' } }))));
    expect(one.querySelector('.kb-pill')!.textContent).toBe('On for all agents');
    // Off says off, ticked or not.
    const off = tileOf(await page(fakeClient(view({ enabled: false, providers: none, antigravity: { state: 'off' } }))));
    expect(off.querySelector('.kb-pill')!.textContent).toBe('Off');
  });

  it('says no CLI is selected once the person unticks the last one on the settings page', async () => {
    const client = fakeClient(view({ providers: { 'claude-code': true, codex: false, antigravity: false }, antigravity: { state: 'off' } }));
    const root = await page(client, 'context7');
    expect(root.querySelector('.kb-pill')!.textContent).toBe('On for all agents');
    tickOf(root, 'claude-code').checked = false;
    root.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.waitFor(() => expect(root.querySelector('.kb-pill')!.textContent).toBe('No CLI selected'));
  });

  it('is left out when the runtime has no Context7 yet, and the other tiles still show', async () => {
    const client = fakeClient(view(), { context7: vi.fn(async () => { throw new ApiError(404, 'not_found', 'No route GET /api/integrations/context7', undefined); }) });
    const root = await page(client);
    expect([...root.querySelectorAll('.int-tile h3')].map((h) => h.textContent)).toEqual(['Sentry', 'DBHub', 'Cloudflare', 'Images', 'Gemini', 'Flow', 'Flow Music', 'Claude Code', 'Codex', 'Antigravity', 'Add MCP server']);
  });
});

describe('The Antigravity line', () => {
  const states: Array<[Context7View['antigravity'], string | null, 'muted' | 'failed' | null]> = [
    [{ state: 'ready' }, null, null],
    [{ state: 'off' }, null, null],
    [{ state: 'pending' }, 'Setting up in Antigravity…', null],
    [{ state: 'switched_off' }, 'Switched off in Antigravity', null],
    [{ state: 'failed', error: 'Antigravity did not add Context7: agy: settings are locked' }, 'Antigravity did not add Context7: agy: settings are locked', 'failed'],
    [{ state: 'not_installed' }, 'Antigravity is not installed', 'muted'],
  ];

  for (const [antigravity, text] of states) {
    it(`shows ${antigravity.state} on the tile and on the settings page`, async () => {
      // A re-check that never answers, so the stored state is what shows.
      const client = fakeClient(view({ antigravity }), { saveContext7: vi.fn(() => new Promise<Context7View>(() => undefined)) });
      for (const integration of [undefined, 'context7']) {
        const root = await page(client, integration);
        const scope = integration ? root : tileOf(root);
        const line = agyLine(scope);
        if (text === null) {
          expect(line).toBeNull();
          continue;
        }
        // While the re-check runs, a stored failure or "not installed" says it is being set up.
        if (antigravity.state === 'failed' || antigravity.state === 'not_installed') expect(line!.textContent).toBe('Setting up in Antigravity…');
        else expect(line!.textContent).toBe(text);
        root.remove();
      }
    });
  }

  for (const [antigravity, text, tone] of states.filter(([, t]) => t !== null)) {
    it(`words ${antigravity.state} once the re-check confirms it, ${tone ?? 'plainly'}`, async () => {
      const client = fakeClient(view({ antigravity }), { saveContext7: vi.fn(async () => view({ antigravity })) });
      for (const integration of [undefined, 'context7']) {
        const root = await page(client, integration);
        await tick();
        const scope = integration ? root : tileOf(root);
        const line = agyLine(scope)!;
        expect(line.textContent).toBe(text);
        expect(line.classList.contains('int-c7__agy--muted')).toBe(tone === 'muted');
        expect(line.classList.contains('int-c7__agy--failed')).toBe(tone === 'failed');
        // Not being installed is no failure: nothing in the alert.
        expect(scope.querySelector('[role="alert"]')!.textContent).toBe('');
        root.remove();
      }
    });
  }

  it('shows a failure the server gave no reason for in words of its own', async () => {
    const client = fakeClient(view({ antigravity: { state: 'failed' } }), { saveContext7: vi.fn(async () => view({ antigravity: { state: 'failed' } })) });
    const root = await page(client);
    await tick();
    expect(agyLine(tileOf(root))!.textContent).toBe('Context7 could not be set up in Antigravity');
  });
});

describe('The Codex line', () => {
  /** The project's Codex list, with the person's own context7 in it as `status` (none when null). */
  const codexWith = (status: McpStatus | null): McpSnapshot => ({
    ...snap('codex'),
    servers: status === null ? [] : [{ name: 'context7', kind: 'own', transport: 'http', host: 'mcp.context7.com', status, inProject: status === 'off' ? null : 'all' }],
  });
  const clientWith = (initial: Context7View, status: McpStatus | null, over: Record<string, unknown> = {}) => fakeClient(initial, {
    mcp: vi.fn(async () => ({ snapshots: { 'claude-code': snap('claude-code'), codex: codexWith(status), antigravity: snap('antigravity') }, assignments: [] })),
    ...over,
  });
  /** The Codex line, or null when it is not shown. */
  const codexLine = (root: ParentNode): HTMLElement | null => {
    const line = root.querySelector<HTMLElement>('.int-c7__codex');
    return line && !line.hidden ? line : null;
  };

  it('says Context7 is switched off in Codex, muted, when the project\'s Codex list has the person\'s own context7 off', async () => {
    const client = clientWith(view(), 'off');
    for (const integration of [undefined, 'context7']) {
      const root = await page(client, integration);
      await tick();
      const scope = integration ? root : tileOf(root);
      const line = codexLine(scope)!;
      expect(line.textContent).toBe('Switched off in Codex');
      expect(line.classList.contains('int-tile__detail')).toBe(true);
      // Not a failure, and not the Antigravity line.
      expect(scope.querySelector('[role="alert"]')!.textContent).toBe('');
      expect(agyLine(scope)).toBeNull();
      root.remove();
    }
    expect(client.mcp).toHaveBeenCalledWith('p1');
  });

  it('says nothing when theirs is on, needs a sign-in or is not there, or when Context7 is not on for Codex', async () => {
    const cases: Array<[Context7View, McpStatus | null]> = [
      [view(), 'on'],
      [view(), 'needs_sign_in'],
      [view(), null],
      [view({ enabled: false, antigravity: { state: 'off' } }), 'off'],
      [view({ providers: { 'claude-code': true, codex: false, antigravity: true } }), 'off'],
    ];
    for (const [initial, status] of cases) {
      for (const integration of [undefined, 'context7']) {
        const root = await page(clientWith(initial, status), integration);
        await tick();
        expect(codexLine(integration ? root : tileOf(root))).toBeNull();
        root.remove();
      }
    }
  });

  it('goes when Context7 is switched off on the tile, and comes back when it is switched on again', async () => {
    const root = await page(clientWith(view(), 'off'));
    const tile = tileOf(root);
    expect(codexLine(tile)).not.toBeNull();
    toggle(switchOf(tile));
    await vi.waitFor(() => expect(switchOf(tile).disabled).toBe(false));
    expect(codexLine(tile)).toBeNull();
    toggle(switchOf(tile));
    await vi.waitFor(() => expect(switchOf(tile).disabled).toBe(false));
    expect(codexLine(tile)!.textContent).toBe('Switched off in Codex');
  });

  it('says so on the tile once Codex is listed for the project the first time', async () => {
    const refreshMcp = vi.fn(async (_projectId: string, provider: ProviderId) => (provider === 'codex' ? codexWith('off') : snap(provider)));
    const client = clientWith(view(), null, {
      mcp: vi.fn(async () => ({ snapshots: { 'claude-code': snap('claude-code'), codex: { ...codexWith(null), checkedAt: null }, antigravity: snap('antigravity') }, assignments: [] })),
      refreshMcp,
    });
    const root = await page(client);
    await vi.waitFor(() => expect(codexLine(tileOf(root))!.textContent).toBe('Switched off in Codex'));
    expect(refreshMcp).toHaveBeenCalledWith('p1', 'codex');
  });

  it('leaves the settings page as it is when the project\'s MCP lists cannot be read', async () => {
    const client = clientWith(view(), 'off', { mcp: vi.fn(async () => { throw new ApiError(500, 'internal', 'boom', undefined); }) });
    const root = await page(client, 'context7');
    await tick();
    expect(codexLine(root)).toBeNull();
    expect(root.querySelector('form.int-c7__form')).not.toBeNull();
    expect(root.querySelector('[role="alert"]')!.textContent).toBe('');
  });
});

describe('The background re-check (C16)', () => {
  for (const state of ['not_installed', 'failed', 'pending'] as const) {
    it(`asks again when the page opens with Antigravity ${state}, without waiting for it, and shows the answer`, async () => {
      const answer = deferred<Context7View>();
      const client = fakeClient(view({ antigravity: state === 'failed' ? { state, error: 'agy: settings are locked' } : { state } }), { saveContext7: vi.fn(() => answer.promise) });
      for (const integration of [undefined, 'context7']) {
        client.saveContext7.mockClear();
        // The page is drawn although the re-check has not answered.
        const root = await page(client, integration);
        const scope = integration ? root : tileOf(root);
        expect(client.saveContext7).toHaveBeenCalledTimes(1);
        expect(client.saveContext7).toHaveBeenCalledWith({});
        expect(agyLine(scope)!.textContent).toBe('Setting up in Antigravity…');
        // The person can still use it meanwhile.
        expect(switchOf(scope).disabled).toBe(false);
        root.remove();
      }
      answer.resolve(view({ antigravity: { state: 'ready' } }));
      await tick();
    });
  }

  it('does not ask again when Antigravity is ready or off', async () => {
    for (const antigravity of [{ state: 'ready' }, { state: 'off' }, { state: 'switched_off' }] as const) {
      const client = fakeClient(view({ antigravity }));
      await page(client);
      await page(client, 'context7');
      expect(client.saveContext7).not.toHaveBeenCalled();
    }
  });

  it('updates the tile when the re-check answers: an agy installed since is set up now', async () => {
    const answer = deferred<Context7View>();
    const client = fakeClient(view({ antigravity: { state: 'not_installed' } }), { saveContext7: vi.fn(() => answer.promise) });
    const tile = tileOf(await page(client));
    answer.resolve(view({ antigravity: { state: 'ready' } }));
    await tick();
    expect(agyLine(tile)).toBeNull();
  });

  it('leaves the line as it was when the re-check fails, and says nothing of it', async () => {
    const client = fakeClient(view({ antigravity: { state: 'not_installed' } }), { saveContext7: vi.fn(async () => { throw new ApiError(500, 'internal', 'Disk full', undefined); }) });
    const tile = tileOf(await page(client));
    await tick();
    expect(agyLine(tile)!.textContent).toBe('Antigravity is not installed');
    expect(tile.querySelector('[role="alert"]')!.textContent).toBe('');
  });

  it('lets a save of the person win over a re-check that answers after it', async () => {
    const check = deferred<Context7View>();
    const save = deferred<Context7View>();
    const saveContext7 = vi.fn((input: Context7Input) => (Object.keys(input).length ? save.promise : check.promise));
    const client = fakeClient(view({ antigravity: { state: 'pending' } }), { saveContext7 });
    const tile = tileOf(await page(client));

    toggle(switchOf(tile));
    save.resolve(view({ enabled: false, antigravity: { state: 'off' } }));
    await tick();
    // The re-check began before the switch, and answers last with what it saw then.
    check.resolve(view({ antigravity: { state: 'failed', error: 'stale' } }));
    await tick();
    expect(switchOf(tile).checked).toBe(false);
    expect(tile.querySelector('.int-tile__status .kb-pill')!.textContent).toBe('Off');
    expect(agyLine(tile)).toBeNull();
  });
});

describe('The Context7 settings page', () => {
  it('is named Context7 under the page title', () => {
    expect(integrationName('context7')).toBe('Context7');
  });

  it('shows the switch, the write-only key, the three CLIs, Save and the way back to the cards', async () => {
    const client = fakeClient(view({ providers: { 'claude-code': true, codex: false, antigravity: true } }));
    const root = await page(client, 'context7');
    expect(client.context7).toHaveBeenCalled();
    expect(root.querySelector('.page-lead')!.textContent).toBe('Context7 gives your agents current docs for the libraries and APIs they work with. These settings apply to every project.');
    expect(root.querySelector('h2')!.textContent).toContain('Context7');
    expect(switchOf(root).checked).toBe(true);

    const key = keyInput(root);
    expect(key.type).toBe('password');
    expect(key.value).toBe('');
    // Chrome ignores "off" on a password field; "new-password" keeps it from filling a saved password in.
    expect(key.getAttribute('autocomplete')).toBe('new-password');
    // The label names it; the hint describes it, outside the label.
    expect(key.closest('label')).toBeNull();
    expect(root.querySelector(`label[for="${key.id}"]`)!.textContent).toBe('API key');
    const hint = document.getElementById(key.getAttribute('aria-describedby')!)!;
    expect(hint.textContent).toBe("Optional: without a key, Context7 works with a lower rate limit. The key is kept in Orqestria's secret store and is never shown again.");
    expect(root.contains(hint)).toBe(true);
    expect(root.textContent).toContain('No API key (lower rate limit)');
    // Nothing to remove while no key is set.
    expect(buttonOf(root, 'Remove')?.hidden ?? true).toBe(true);

    const fieldset = root.querySelector('fieldset')!;
    expect(fieldset.querySelector('legend')!.textContent).toBe('Which CLIs get it');
    expect((['claude-code', 'codex', 'antigravity'] as const).map((p) => [tickOf(root, p).closest('label')!.textContent, tickOf(root, p).checked])).toEqual([
      ['Claude Code', true],
      ['Codex', false],
      ['Antigravity', true],
    ]);
    expect(buttonOf(root, 'Save')!.type).toBe('submit');
    const back = [...root.querySelectorAll('a')].find((a) => a.textContent === 'Back to the cards')!;
    expect(back.getAttribute('href')).toBe('#/integrations');
  });

  it('saves what changed in the CLIs and the key, is busy meanwhile, and shows no key afterwards', async () => {
    const answer = deferred<Context7View>();
    const client = fakeClient(view(), { saveContext7: vi.fn(() => answer.promise) });
    const root = await page(client, 'context7');
    const form = root.querySelector('form.int-c7__form')!;
    const status = root.querySelector<HTMLElement>('.int-c7__status')!;
    tickOf(root, 'codex').checked = false;
    type(keyInput(root), `  ${KEY} `);
    submit(root);
    // The status line is outside the busy form, so "Saving…" is announced while the save runs.
    expect(status.closest('[aria-busy="true"]')).toBeNull();
    expect(root.querySelector('.int-c7__status')).toBe(status);

    expect(client.saveContext7).toHaveBeenCalledWith({ providers: { codex: false }, apiKey: KEY });
    expect(form.getAttribute('aria-busy')).toBe('true');
    for (const control of [keyInput(root), tickOf(root, 'claude-code'), tickOf(root, 'codex'), buttonOf(root, 'Save')!, switchOf(root)]) expect(control.disabled).toBe(true);
    expect(root.querySelector('.int-c7__status')!.textContent).toBe('Saving…');
    expect(root.querySelector('.int-c7__status')!.getAttribute('aria-live')).toBe('polite');

    answer.resolve(view({ providers: { 'claude-code': true, codex: false, antigravity: true }, hasApiKey: true }));
    await tick();
    expect(form.getAttribute('aria-busy')).toBe('false');
    expect(keyInput(root).value).toBe('');
    expect(keyInput(root).disabled).toBe(false);
    expect(tickOf(root, 'codex').checked).toBe(false);
    expect(root.querySelector('.int-c7__status')).toBe(status);
    expect(status.textContent).toBe('Saved.');
    expect(root.textContent).toContain('API key set');
    expect(root.innerHTML).not.toContain('SENTINEL');
    expect(buttonOf(root, 'Remove')!.hidden).toBe(false);
  });

  it('keeps the ticks the person changed when the re-check or the switch answers before Save', async () => {
    const check = deferred<Context7View>();
    const saveContext7 = vi.fn((input: Context7Input) => (Object.keys(input).length ? Promise.resolve(view({ enabled: false, antigravity: { state: 'off' } })) : check.promise));
    const client = fakeClient(view({ antigravity: { state: 'pending' } }), { saveContext7 });
    const root = await page(client, 'context7');
    tickOf(root, 'codex').checked = false;
    check.resolve(view());
    await tick();
    expect(tickOf(root, 'codex').checked).toBe(false);
    toggle(switchOf(root));
    await tick();
    expect(tickOf(root, 'codex').checked).toBe(false);
    submit(root);
    expect(saveContext7).toHaveBeenLastCalledWith({ providers: { codex: false } });
  });

  it('sends only the CLIs that changed, and no key when none was typed', async () => {
    const client = fakeClient(view({ providers: { 'claude-code': true, codex: false, antigravity: true } }));
    const root = await page(client, 'context7');
    tickOf(root, 'codex').checked = true;
    tickOf(root, 'antigravity').checked = false;
    type(keyInput(root), '   ');
    submit(root);
    await tick();
    expect(client.saveContext7).toHaveBeenCalledWith({ providers: { codex: true, antigravity: false } });
  });

  it('keeps the typed key and says why when the save is refused', async () => {
    const client = fakeClient(view(), { saveContext7: vi.fn(async () => { throw new ApiError(400, 'validation_error', 'The API key cannot be empty', undefined); }) });
    const root = await page(client, 'context7');
    type(keyInput(root), 'bad key');
    submit(root);
    await tick();
    expect(root.querySelector('[role="alert"]')!.textContent).toBe('The API key cannot be empty');
    expect(keyInput(root).value).toBe('bad key');
    expect(keyInput(root).disabled).toBe(false);
    expect(root.querySelector('.int-c7__status')!.textContent).toBe('');
    expect(root.textContent).toContain('No API key (lower rate limit)');
  });

  it('empties the key field once the person leaves the page, also after a refused save', async () => {
    const leave = (hash: string) => {
      location.hash = hash;
      window.dispatchEvent(new Event('hashchange'));
    };
    for (const refused of [false, true]) {
      const client = fakeClient(view(), refused ? { saveContext7: vi.fn(async () => { throw new ApiError(400, 'validation_error', 'The API key cannot be empty', undefined); }) } : {});
      leave('#/integrations/context7');
      const root = await page(client, 'context7');
      type(keyInput(root), KEY);
      if (refused) {
        submit(root);
        await tick();
        expect(keyInput(root).value).toBe(KEY);
      }
      // A change of the hash that stays on the page keeps it.
      window.dispatchEvent(new Event('hashchange'));
      expect(keyInput(root).value).toBe(KEY);
      // The page stays in the document, hidden, when another page opens: the key must not.
      leave('#/board');
      expect(keyInput(root).value).toBe('');
      expect(root.innerHTML).not.toContain('SENTINEL');
      document.body.replaceChildren();
    }
    leave('');
  });

  it('removes the key with Remove, and moves the focus to the key field', async () => {
    const client = fakeClient(view({ hasApiKey: true }));
    const root = await page(client, 'context7');
    expect(root.textContent).toContain('API key set');
    const remove = buttonOf(root, 'Remove')!;
    expect(remove.hidden).toBe(false);
    expect(remove.getAttribute('aria-label')).toBe('Remove the API key');
    remove.focus();
    remove.click();
    expect(client.saveContext7).toHaveBeenCalledWith({ apiKey: null });
    await tick();
    expect(root.textContent).toContain('No API key (lower rate limit)');
    expect(remove.hidden).toBe(true);
    expect(root.querySelector('.int-c7__status')!.textContent).toBe('API key removed.');
    expect(document.activeElement).toBe(keyInput(root));
  });

  it('switches Context7 on and off there too, and puts the switch back when the save fails', async () => {
    const saveContext7 = vi.fn()
      .mockResolvedValueOnce(view({ enabled: false, antigravity: { state: 'off' } }))
      .mockRejectedValueOnce(new ApiError(500, 'internal', 'Disk full', undefined));
    const client = fakeClient(view(), { saveContext7 });
    const root = await page(client, 'context7');
    const input = switchOf(root);

    toggle(input);
    await tick();
    expect(saveContext7).toHaveBeenLastCalledWith({ enabled: false });
    expect(input.checked).toBe(false);
    expect(root.querySelector('h2 .kb-pill')!.textContent).toBe('Off');

    toggle(input);
    await tick();
    expect(saveContext7).toHaveBeenLastCalledWith({ enabled: true });
    expect(input.checked).toBe(false);
    expect(root.querySelector('[role="alert"]')!.textContent).toBe('Disk full');
    expect(root.querySelector('h2 .kb-pill')!.textContent).toBe('Off');
  });
});

describe('The Context7 styles', () => {
  const css = readFileSync(join(__dirname, '../src/knowledge.css'), 'utf8');
  const rules = css.split('\n').filter((line) => line.includes('int-c7'));

  it('draws a failure in the strong danger colour, which reads at 12 px (the light one is below 4.5:1 on white)', () => {
    const failed = rules.find((line) => line.startsWith('.int-c7__agy--failed'))!;
    expect(failed).toContain('var(--cai-danger-strong)');
  });

  it('mutes the Codex line, as the Antigravity one that is no failure', () => {
    const codex = rules.find((line) => line.startsWith('.int-c7__codex,'))!;
    expect(codex).toContain('var(--cai-text-muted)');
  });

  it('never takes an empty live line out of the accessibility tree', () => {
    for (const line of rules.filter((rule) => rule.includes(':empty'))) expect(line, line).not.toMatch(/display:\s*none|visibility:\s*hidden/);
  });
});
