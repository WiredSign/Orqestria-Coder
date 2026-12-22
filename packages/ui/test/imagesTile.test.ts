/**
 * The Images tile on the Integrations page (app/imagesSettings.ts): one switch, a pill, one line on
 * whether Codex can make the pictures, and the line on Antigravity. It has no settings page. The
 * client is a fake: nothing reaches the network and no CLI runs.
 */
import { overwriteGetLocale } from '@orqestria/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderIntegrationsPage } from '../app/integrations';
import { ApiError, type ImagesInput, type ImagesView, type McpSnapshot, type OrqestriaClient, type ProviderId } from '../src/client/api';

const tick = () => new Promise((r) => setTimeout(r, 0));

const view = (over: Partial<ImagesView> = {}): ImagesView => ({ enabled: true, state: 'ready', antigravity: { state: 'ready' }, ...over });

/** A promise the test settles by hand, to look at the tile while a save is under way. */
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

/** A runtime for the Integrations page: Sentry not set up, every CLI listed already, Context7 off, and the image tool as `initial`. */
function fakeClient(initial: ImagesView, over: Record<string, unknown> = {}) {
  return {
    sentry: vi.fn(async () => ({ integration: null, issues: [] })),
    mcp: vi.fn(async () => ({ snapshots: { 'claude-code': snap('claude-code'), codex: snap('codex'), antigravity: snap('antigravity') }, assignments: [] })),
    team: async () => [],
    mcpInstalls: async () => [],
    context7: async () => ({ enabled: false, providers: { 'claude-code': true, codex: true, antigravity: true }, hasApiKey: false, antigravity: { state: 'off' } }),
    saveContext7: vi.fn(),
    images: vi.fn(async () => initial),
    saveImages: vi.fn(async (input: ImagesInput): Promise<ImagesView> => ({ ...initial, ...(input.enabled === undefined ? {} : { enabled: input.enabled }) })),
    ...over,
  };
}

/** A runtime that has no image tool at all (one older than this tile): the client has neither call. */
function clientWithoutImages() {
  const { images: _images, saveImages: _saveImages, ...rest } = fakeClient(view());
  return rest;
}

async function page(client: object): Promise<HTMLElement> {
  const root = document.body.appendChild(document.createElement('div'));
  await renderIntegrationsPage(root, { client: client as unknown as OrqestriaClient, projectId: 'p1', openWorkItem: () => undefined });
  return root;
}

const tileOf = (root: ParentNode) => root.querySelector<HTMLElement>('.int-tile[aria-label="Images"]')!;
const switchOf = (root: ParentNode) => root.querySelector<HTMLInputElement>('input[role="switch"][aria-label="Images enabled"]')!;
const pillOf = (root: ParentNode) => root.querySelector<HTMLElement>('.int-tile__status .kb-pill')!;
const lines = (root: ParentNode) => [...root.querySelectorAll('.int-tile__detail')].map((line) => line.textContent);
const titles = (root: ParentNode) => [...root.querySelectorAll('.int-tile h3')].map((title) => title.textContent);

function toggle(input: HTMLInputElement): void {
  input.checked = !input.checked;
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('The Images tile', () => {
  it('shows the switch and that it works through ChatGPT', async () => {
    const tile = tileOf(await page(fakeClient(view())));
    expect(tile.querySelector('.int-tile__title span')!.textContent).toBe('Built in');
    expect(tile.querySelector('.int-tile__description')!.textContent).toBe('Agents make illustrations, visual designs, backgrounds and concepts with your ChatGPT plan. Each image shows up beside the task or reply it was made for.');
    const input = switchOf(tile);
    expect(input.checked).toBe(true);
    expect(input.type).toBe('checkbox');
    expect(pillOf(tile).textContent).toBe('On');
    expect(pillOf(tile).classList.contains('kb-pill--green')).toBe(true);
    expect(lines(tile)).toContain('Works through ChatGPT in Codex.');
    expect(tile.classList.contains('is-inactive')).toBe(false);
    // The logo is a boxicon, and there is nothing to configure: no link, no settings page.
    expect(tile.querySelector('.int-tile__logo i.bx-image')).not.toBeNull();
    expect(tile.querySelector('a')).toBeNull();
  });

  it('says why it is not available', async () => {
    const reasons: Array<[ImagesView['state'], string]> = [
      ['not_installed', 'Codex is not installed.'],
      ['not_signed_in', 'Codex is not signed in. Sign in with ChatGPT.'],
      ['api_key', 'Codex is signed in with an API key. Sign in with ChatGPT instead.'],
      ['unknown', 'Could not check Codex.'],
      ['check_failed', 'Could not determine whether you are signed in. Try the check again.'],
    ];
    for (const [state, line] of reasons) {
      const tile = tileOf(await page(fakeClient(view({ state }))));
      expect(lines(tile), state).toContain(line);
      expect(lines(tile), state).not.toContain('Works through ChatGPT in Codex.');
      expect(pillOf(tile).classList.contains('kb-pill--gray'), state).toBe(true);
      expect(pillOf(tile).classList.contains('kb-pill--green'), state).toBe(false);
      // The switch still says what the person chose, so it can be switched off.
      expect(switchOf(tile).checked, state).toBe(true);
      document.body.replaceChildren();
    }
  });

  it('says it could not check Codex for a state it does not know (a newer runtime)', async () => {
    const tile = tileOf(await page(fakeClient(view({ state: 'signed_in_elsewhere' as ImagesView['state'] }))));
    expect(lines(tile)).toContain('Could not check Codex.');
    expect(pillOf(tile).classList.contains('kb-pill--gray')).toBe(true);
    expect(switchOf(tile).checked).toBe(true);
  });

  it('shows Off, greyed, and still says whether Codex could make them', async () => {
    const tile = tileOf(await page(fakeClient(view({ enabled: false }))));
    expect(pillOf(tile).textContent).toBe('Off');
    expect(pillOf(tile).classList.contains('kb-pill--gray')).toBe(true);
    expect(tile.classList.contains('is-inactive')).toBe(true);
    expect(switchOf(tile).checked).toBe(false);
    expect(lines(tile)).toContain('Works through ChatGPT in Codex.');
  });

  it('switching off saves and greys the tile', async () => {
    const client = fakeClient(view());
    const tile = tileOf(await page(client));
    toggle(switchOf(tile));
    await tick();
    expect(client.saveImages).toHaveBeenCalledTimes(1);
    expect(client.saveImages).toHaveBeenCalledWith({ enabled: false });
    expect(tile.classList.contains('is-inactive')).toBe(true);
    expect(switchOf(tile).checked).toBe(false);
    expect(pillOf(tile).textContent).toBe('Off');
    expect(tile.querySelector('.int-tile__error')!.textContent).toBe('');
  });

  it('is busy while the save runs, then shows what Codex is like now', async () => {
    const answer = deferred<ImagesView>();
    const client = fakeClient(view(), { saveImages: vi.fn(() => answer.promise) });
    const tile = tileOf(await page(client));
    const input = switchOf(tile);
    toggle(input);
    // At once: the switch is as the person flipped it, and cannot be flipped again until the save answers.
    expect(input.checked).toBe(false);
    expect(input.disabled).toBe(true);
    expect(input.getAttribute('aria-busy')).toBe('true');
    expect(tile.textContent).toContain('Saving…');
    // The answer carries a fresh look at Codex: signed out meanwhile.
    answer.resolve({ enabled: false, state: 'not_signed_in', antigravity: { state: 'off' } });
    await tick();
    expect(input.disabled).toBe(false);
    expect(input.getAttribute('aria-busy')).toBe('false');
    expect(input.title).toBe('Off');
    expect(tile.textContent).not.toContain('Saving…');
    expect(lines(tile)).toContain('Codex is not signed in. Sign in with ChatGPT.');
  });

  it('puts the switch back and says why when the save fails', async () => {
    const client = fakeClient(view(), { saveImages: vi.fn(async () => { throw new ApiError(500, 'internal', 'Disk full', undefined); }) });
    const tile = tileOf(await page(client));
    toggle(switchOf(tile));
    await tick();
    expect(switchOf(tile).checked).toBe(true);
    expect(switchOf(tile).disabled).toBe(false);
    expect(tile.classList.contains('is-inactive')).toBe(false);
    const error = tile.querySelector('.int-tile__error')!;
    expect(error.getAttribute('role')).toBe('alert');
    expect(error.textContent).toBe('Disk full');
    // The next save clears the message.
    client.saveImages.mockImplementation(async () => view({ enabled: false }));
    toggle(switchOf(tile));
    await tick();
    expect(tile.querySelector('.int-tile__error')!.textContent).toBe('');
  });

  it('gives the focus back to the switch once the save is done', async () => {
    const answer = deferred<ImagesView>();
    const tile = tileOf(await page(fakeClient(view(), { saveImages: vi.fn(() => answer.promise) })));
    const input = switchOf(tile);
    input.focus();
    toggle(input);
    // Chromium drops the focus of a control that gets disabled.
    input.blur();
    answer.resolve(view({ enabled: false }));
    await tick();
    expect(document.activeElement).toBe(input);
  });

  it('follows the built-in service integrations, before the CLI tiles and the Add tile', async () => {
    const root = await page(fakeClient(view()));
    expect(titles(root)).toEqual(['Sentry', 'Context7', 'DBHub', 'Cloudflare', 'Images', 'Gemini', 'Flow', 'Flow Music', 'Claude Code', 'Codex', 'Antigravity', 'Add MCP server']);
  });

  it('a client without images still renders the other tiles', async () => {
    const root = await page(clientWithoutImages());
    expect(titles(root)).toEqual(['Sentry', 'Context7', 'DBHub', 'Cloudflare', 'Gemini', 'Flow', 'Flow Music', 'Claude Code', 'Codex', 'Antigravity', 'Add MCP server']);
  });

  it('a runtime that cannot answer for images still renders the other tiles', async () => {
    const root = await page(fakeClient(view(), { images: vi.fn(async () => { throw new ApiError(404, 'not_found', 'Not found', undefined); }) }));
    expect(titles(root)).toEqual(['Sentry', 'Context7', 'DBHub', 'Cloudflare', 'Gemini', 'Flow', 'Flow Music', 'Claude Code', 'Codex', 'Antigravity', 'Add MCP server']);
  });
});

/** The Antigravity line, or null when it says nothing. */
const agyLine = (root: ParentNode): HTMLElement | null => {
  const line = root.querySelector<HTMLElement>('.int-images__agy');
  return line && line.textContent ? line : null;
};

describe("The Images tile's Antigravity line", () => {
  afterEach(() => overwriteGetLocale(() => 'en'));

  type Agy = ImagesView['antigravity'];
  const ERROR = 'Antigravity did not add the Images server: agy: settings are locked';
  /** Each state's line in each language, and its tone: the runtime's own text for a failure, which is already in the page's language. */
  const LINES: Record<'en' | 'hu' | 'de', Array<[Agy, string, 'plain' | 'muted' | 'failed']>> = {
    en: [
      [{ state: 'ready' }, 'Agents on Antigravity can use it too.', 'plain'],
      [{ state: 'pending' }, 'Setting up in Antigravity…', 'plain'],
      [{ state: 'switched_off' }, 'Switched off in Antigravity, so agents on Antigravity cannot use it.', 'plain'],
      [{ state: 'name_taken' }, 'Antigravity already has a server of yours named orqestria_images, so agents on Antigravity cannot use it.', 'plain'],
      [{ state: 'other_orqestria' }, 'Another Orqestria on this computer has it set up in Antigravity, so agents on Antigravity here cannot use it.', 'plain'],
      [{ state: 'not_installed' }, 'Antigravity is not installed.', 'muted'],
      [{ state: 'failed', error: ERROR }, ERROR, 'failed'],
      [{ state: 'failed' }, 'Images could not be set up in Antigravity.', 'failed'],
    ],
    hu: [
      [{ state: 'ready' }, 'Az Antigravityn futó ügynökök is használhatják.', 'plain'],
      [{ state: 'pending' }, 'Beállítás az Antigravityben…', 'plain'],
      [{ state: 'switched_off' }, 'Az Antigravityben ki van kapcsolva, így az Antigravityn futó ügynökök nem használhatják.', 'plain'],
      [{ state: 'name_taken' }, 'Az Antigravityben már van egy saját orqestria_images nevű szervered, így az Antigravityn futó ügynökök nem használhatják.', 'plain'],
      [{ state: 'other_orqestria' }, 'Ezen a gépen egy másik Orqestria állította be az Antigravityben, így az itteni Antigravity-ügynökök nem használhatják.', 'plain'],
      [{ state: 'not_installed' }, 'Az Antigravity nincs telepítve.', 'muted'],
      [{ state: 'failed' }, 'A Képeket nem sikerült beállítani az Antigravityben.', 'failed'],
    ],
    de: [
      [{ state: 'ready' }, 'Agenten auf Antigravity können es auch nutzen.', 'plain'],
      [{ state: 'pending' }, 'Wird in Antigravity eingerichtet…', 'plain'],
      [{ state: 'switched_off' }, 'In Antigravity ausgeschaltet, daher können Agenten auf Antigravity es nicht nutzen.', 'plain'],
      [{ state: 'name_taken' }, 'Antigravity hat schon einen eigenen Server von dir namens orqestria_images, daher können Agenten auf Antigravity es nicht nutzen.', 'plain'],
      [{ state: 'other_orqestria' }, 'Ein anderes Orqestria auf diesem Computer hat es in Antigravity eingerichtet, daher können Agenten auf Antigravity es hier nicht nutzen.', 'plain'],
      [{ state: 'not_installed' }, 'Antigravity ist nicht installiert.', 'muted'],
      [{ state: 'failed' }, 'Die Bilder-Integration konnte in Antigravity nicht eingerichtet werden.', 'failed'],
    ],
  };

  for (const [language, cases] of Object.entries(LINES) as Array<[keyof typeof LINES, (typeof LINES)['en']]>) {
    it(`says what agents on Antigravity get, in ${language}`, async () => {
      overwriteGetLocale(() => language);
      for (const [antigravity, text, tone] of cases) {
        // A state that may have changed meanwhile is asked about again (below): here the answer is the same view.
        // The tile's name is in the page's language too.
        const tile = (await page(fakeClient(view({ antigravity }), { saveImages: vi.fn(async () => view({ antigravity })) }))).querySelector<HTMLElement>('.int-tile.int-images')!;
        await tick();
        const line = agyLine(tile)!;
        expect(line.textContent, JSON.stringify(antigravity)).toBe(text);
        expect(line.classList.contains('int-images__agy--muted')).toBe(tone === 'muted');
        expect(line.classList.contains('int-images__agy--failed')).toBe(tone === 'failed');
        document.body.replaceChildren();
      }
    });
  }

  it('says nothing of Antigravity while Images is off there, or for a state it does not know (a newer runtime)', async () => {
    for (const antigravity of [{ state: 'off' }, { state: 'set_up_elsewhere' }] as Agy[]) {
      const tile = tileOf(await page(fakeClient(view({ enabled: false, antigravity }))));
      expect(agyLine(tile), antigravity.state).toBeNull();
      // The line stays in the page, empty, so what it says next is announced.
      expect(tile.querySelector('.int-images__agy')!.getAttribute('aria-live')).toBe('polite');
      document.body.replaceChildren();
    }
  });

  it('shows what the save came to in Antigravity once it answers', async () => {
    const answer = deferred<ImagesView>();
    const client = fakeClient(view({ enabled: false, antigravity: { state: 'off' } }), { saveImages: vi.fn(() => answer.promise) });
    const tile = tileOf(await page(client));
    toggle(switchOf(tile));
    answer.resolve(view({ antigravity: { state: 'ready' } }));
    await tick();
    expect(agyLine(tile)!.textContent).toBe('Agents on Antigravity can use it too.');
  });

  it('asks again in the background when the tile opens with Antigravity pending, failed or not installed, and shows the answer', async () => {
    for (const antigravity of [{ state: 'pending' }, { state: 'failed', error: ERROR }, { state: 'not_installed' }] as Agy[]) {
      const answer = deferred<ImagesView>();
      const client = fakeClient(view({ antigravity }), { saveImages: vi.fn(() => answer.promise) });
      const tile = tileOf(await page(client));
      expect(client.saveImages).toHaveBeenCalledTimes(1);
      expect(client.saveImages).toHaveBeenCalledWith({});
      expect(agyLine(tile)!.textContent).toBe('Setting up in Antigravity…');
      // The person can still use the switch meanwhile.
      expect(switchOf(tile).disabled).toBe(false);
      answer.resolve(view({ antigravity: { state: 'ready' } }));
      await tick();
      expect(agyLine(tile)!.textContent).toBe('Agents on Antigravity can use it too.');
      document.body.replaceChildren();
    }
  });

  it("does not ask again when Antigravity is ready, off, switched off, or has the person's server or another Orqestria's", async () => {
    for (const antigravity of [{ state: 'ready' }, { state: 'off' }, { state: 'switched_off' }, { state: 'name_taken' }, { state: 'other_orqestria' }] as Agy[]) {
      const client = fakeClient(view({ antigravity }));
      await page(client);
      expect(client.saveImages, antigravity.state).not.toHaveBeenCalled();
      document.body.replaceChildren();
    }
  });

  it('leaves the line as it was when the re-check fails, and says nothing of it', async () => {
    const client = fakeClient(view({ antigravity: { state: 'not_installed' } }), { saveImages: vi.fn(async () => { throw new ApiError(500, 'internal', 'Disk full', undefined); }) });
    const tile = tileOf(await page(client));
    await tick();
    expect(agyLine(tile)!.textContent).toBe('Antigravity is not installed.');
    expect(tile.querySelector('.int-tile__error')!.textContent).toBe('');
  });

  it('lets a save of the person win over a re-check that answers after it', async () => {
    const check = deferred<ImagesView>();
    const save = deferred<ImagesView>();
    const saveImages = vi.fn((input: ImagesInput) => (Object.keys(input).length ? save.promise : check.promise));
    const tile = tileOf(await page(fakeClient(view({ antigravity: { state: 'pending' } }), { saveImages })));
    toggle(switchOf(tile));
    save.resolve(view({ enabled: false, antigravity: { state: 'off' } }));
    await tick();
    // The re-check began before the switch, and answers last with what it saw then.
    check.resolve(view({ antigravity: { state: 'failed', error: 'stale' } }));
    await tick();
    expect(switchOf(tile).checked).toBe(false);
    expect(pillOf(tile).textContent).toBe('Off');
    expect(agyLine(tile)).toBeNull();
  });
});
