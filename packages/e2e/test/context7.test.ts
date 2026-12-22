/**
 * The built-in Context7 in the real Chrome: its tile on the Integrations page, right after Sentry's,
 * and its settings page. The harness starts with Context7 off and its CLIs are fakes (src/harness.ts):
 * Antigravity is set up against the fake list and runner and an empty home, so `app.cli` shows what
 * the CLIs were asked and nothing real was started. What the tests do in order: the tile, the switch
 * on the tile (and the focus through its save), then the settings page (the write-only key, the
 * refused key, the ticks and the switch).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { open, startApp, type App } from '../src/harness.ts';

const INTEGRATIONS_READY = '.int-tile[aria-label="Antigravity"] time';
const SETTINGS_READY = '.int-c7-settings form';
const TILE = '.int-tile[aria-label="Context7"]';
const PAGE = '.int-c7-settings';
const ROUTE = '**/api/integrations/context7';
const KEY = 'ctx7sk-e2e-0123456789abcdef';
const ON = 'On for all agents';
const NO_KEY = 'No API key (lower rate limit)';

let app: App;
beforeAll(async () => {
  app = await startApp();
});
afterAll(async () => {
  await app?.close();
});

const activeLabel = () => app.page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.id ?? null);

describe('Context7 on the Integrations page', () => {
  it('has its tile right after Sentry, switched off in the harness, with nothing to say about Antigravity', async () => {
    await open(app, 'integrations', INTEGRATIONS_READY);
    const labels = await app.page.locator('.int-tiles > .int-tile').evaluateAll((els) => els.map((el) => el.getAttribute('aria-label')));
    expect(labels.slice(0, 2)).toEqual(['Sentry', 'Context7']);
    const tile = app.page.locator(TILE);
    expect(await tile.locator('.kb-pill').textContent()).toBe('Off');
    expect(await tile.locator('.int-switch').isChecked()).toBe(false);
    expect(await tile.locator('.int-c7__agy').textContent()).toBe('');
    expect(await tile.locator('.int-tile__error').textContent()).toBe('');
    expect(await tile.locator('.int-tile__configure').getAttribute('href')).toBe('#/integrations/context7');
    // Opening the page asked no CLI anything.
    expect(app.cli.runs).toEqual([]);
  });

  it('switches on from the tile with the keyboard, and gives the focus back to the switch once the save is done', async () => {
    await open(app, 'integrations', INTEGRATIONS_READY);
    // The real save sets Antigravity up first and takes a while; here it waits a moment so the busy state can be seen.
    await app.page.route(ROUTE, async (route) => {
      if (route.request().method() === 'POST') await new Promise<void>((resolve) => setTimeout(resolve, 400));
      await route.continue();
    });
    const toggle = app.page.locator(`${TILE} .int-switch`);
    try {
      await toggle.focus();
      await app.page.keyboard.press('Space');
      await app.page.waitForSelector(`${TILE} .int-switch[aria-busy="true"]`);
      expect(await toggle.isDisabled()).toBe(true);
      expect(await app.page.locator(`${TILE} .int-c7__agy`).textContent()).toContain('Saving');
      await app.page.waitForSelector(`${TILE} .int-switch[aria-busy="false"]`);
    } finally {
      await app.page.unroute(ROUTE);
    }

    expect(await toggle.isEnabled()).toBe(true);
    expect(await toggle.isChecked()).toBe(true);
    expect(await app.page.locator(`${TILE} .kb-pill`).textContent()).toBe(ON);
    // Chromium drops the focus of a control that gets disabled; the tile puts it back.
    expect(await activeLabel()).toBe('Context7 enabled');
    // The runtime set Antigravity up on its fakes: the person's own context7 in the fake list is used as it is, so nothing was added.
    expect(app.rt.context7.view().antigravity.state).toBe('ready');
    expect(await app.page.locator(`${TILE} .int-c7__agy`).textContent()).toBe('');
    expect(app.cli.runs).toEqual([]);
  });
});

describe('Context7 settings page', () => {
  it('keeps the API key write-only: saved, shown nowhere, and removed again', async () => {
    await open(app, 'integrations/context7', SETTINGS_READY);
    expect(await app.page.locator(`${PAGE} .kb-pill`).textContent()).toBe(ON);
    expect(await app.page.locator(`${PAGE} .int-c7__key-state`).textContent()).toBe(NO_KEY);
    expect(await app.page.locator('#int-c7-key').getAttribute('type')).toBe('password');
    const remove = app.page.locator(`${PAGE} button[aria-label="Remove the API key"]`);
    expect(await remove.isHidden()).toBe(true);

    await app.page.locator('#int-c7-key').fill(KEY);
    await app.page.locator(`${PAGE} button[type="submit"]`).click();
    await app.page.waitForFunction(() => document.querySelector('.int-c7__status')?.textContent === 'Saved.');
    expect(await app.page.locator('#int-c7-key').inputValue()).toBe('');
    expect(await app.page.locator(`${PAGE} .int-c7__key-state`).textContent()).toBe('API key set');
    expect(await remove.isVisible()).toBe(true);
    expect(app.rt.context7.apiKey()).toBe(KEY);
    // The key is in the secret store and nowhere else: not in the page, the database, or any CLI's arguments.
    expect(await app.page.evaluate(() => document.documentElement.outerHTML)).not.toContain(KEY);
    const tables = app.rt.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
    expect(JSON.stringify(tables.map(({ name }) => app.rt.db.prepare(`SELECT * FROM "${name}"`).all()))).not.toContain(KEY);
    expect(JSON.stringify(app.cli.runs)).not.toContain(KEY);

    // Remove hides once the key is gone, so the focus moves on to the key field.
    await remove.click();
    await app.page.waitForFunction(() => document.querySelector('.int-c7__status')?.textContent === 'API key removed.');
    expect(await app.page.locator(`${PAGE} .int-c7__key-state`).textContent()).toBe(NO_KEY);
    expect(await remove.isHidden()).toBe(true);
    expect(app.rt.context7.apiKey()).toBeNull();
    expect(await activeLabel()).toBe('int-c7-key');
  });

  it('says why a key is refused and keeps what was typed so it can be corrected', async () => {
    await open(app, 'integrations/context7', SETTINGS_READY);
    await app.page.locator('#int-c7-key').fill('not a valid key');
    await app.page.locator(`${PAGE} button[type="submit"]`).click();
    await app.page.waitForFunction(() => (document.querySelector('.int-c7-settings .cai-error')?.textContent ?? '') !== '');
    expect(await app.page.locator(`${PAGE} .cai-error`).textContent()).toContain('cannot be empty');
    expect(await app.page.locator('#int-c7-key').inputValue()).toBe('not a valid key');
    expect(app.rt.context7.apiKey()).toBeNull();
    expect(await app.page.locator(`${PAGE} form`).getAttribute('aria-busy')).toBe('false');
    // The next save of a good value clears the line.
    await app.page.locator('#int-c7-key').fill(KEY);
    await app.page.locator(`${PAGE} button[type="submit"]`).click();
    await app.page.waitForFunction(() => document.querySelector('.int-c7__status')?.textContent === 'Saved.');
    expect(await app.page.locator(`${PAGE} .cai-error`).textContent()).toBe('');
    expect(app.rt.context7.apiKey()).toBe(KEY);
  });

  it('saves which CLIs get it, and switching it off takes Antigravity back and leaves the key', async () => {
    await open(app, 'integrations/context7', SETTINGS_READY);
    const ticks = await app.page.locator(`${PAGE} .int-c7__cli`).evaluateAll((els) => els.map((el) => ({ value: (el as HTMLInputElement).value, checked: (el as HTMLInputElement).checked })));
    expect(ticks).toEqual([{ value: 'claude-code', checked: true }, { value: 'codex', checked: true }, { value: 'antigravity', checked: true }]);
    await app.page.locator(`${PAGE} .int-c7__cli[value="codex"]`).uncheck();
    await app.page.locator(`${PAGE} button[type="submit"]`).click();
    await app.page.waitForFunction(() => document.querySelector('.int-c7__status')?.textContent === 'Saved.');
    expect(app.rt.context7.view().providers).toEqual({ 'claude-code': true, codex: false, antigravity: true });

    await app.page.locator(`${PAGE} .int-switch`).click();
    await app.page.waitForSelector(`${PAGE} .kb-pill--gray`);
    expect(await app.page.locator(`${PAGE} .kb-pill`).textContent()).toBe('Off');
    expect(app.rt.context7.view().enabled).toBe(false);
    expect(app.rt.context7.view().antigravity.state).toBe('off');
    expect(app.rt.context7.apiKey()).toBe(KEY);
    expect(app.cli.runs).toEqual([]);
  });
});
