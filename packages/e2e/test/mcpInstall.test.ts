/**
 * Adding an MCP server from the Integrations page, in the real Chrome. The registry fills the form,
 * the preview shows the commands, nothing runs until Install, Install runs exactly the commands
 * the preview showed, the tile counts the install and Remove takes it away; a secret typed into the
 * form reaches the CLI once and is kept nowhere. The CLIs, the registry and GitHub are the
 * harness's fakes (src/harness.ts): `app.cli` says what they were asked, and nothing was started.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { open, startApp, type App } from '../src/harness.ts';

const INTEGRATIONS_READY = '.int-tile[aria-label="Antigravity"] time';
const TILE_COUNT = '.int-mcpi-tile .int-tile__detail';
const SECRET = 'sk-test-0123456789abcdef';

let app: App;
beforeAll(async () => {
  app = await startApp();
});
afterAll(async () => {
  await app?.close();
});

const commandLine = (call: { binary: string; args: string[] }): string => [call.binary, ...call.args].join(' ');
const tileCount = () => app.page.locator(TILE_COUNT).textContent();

/** Opens the add dialog from the tile, with the previews settled. */
async function openAddDialog(): Promise<void> {
  await open(app, 'integrations', INTEGRATIONS_READY);
  await app.page.locator('.int-mcpi-tile__open').click();
  await app.page.waitForSelector('dialog.int-mcpi[open] .int-mcpi__preview[aria-busy="false"]');
}

/** Presses Install and waits for a result line per CLI that was asked. */
async function install(lines: number): Promise<string[]> {
  await app.page.locator('.int-mcpi__actions .cai-button--dark').click();
  await app.page.waitForFunction((count) => document.querySelectorAll('.int-mcpi__result-line').length === count, lines);
  return app.page.locator('.int-mcpi__result-line').evaluateAll((els) => els.map((el) => el.textContent ?? ''));
}

/** Closes the dialog (its Cancel button reads Close once something was installed) and waits for it to go. */
async function closeAddDialog(): Promise<void> {
  await app.page.locator('.int-mcpi__actions button').first().click();
  await app.page.waitForSelector('dialog.int-mcpi', { state: 'detached' });
}

describe('Add MCP server', () => {
  it('fills from the registry, runs nothing before Install, then runs only the commands it showed', async () => {
    await openAddDialog();
    expect(await tileCount()).toContain(': 0');

    await app.page.locator('.int-mcpi__query').fill('context7');
    await app.page.locator('.int-mcpi__find button').click();
    await app.page.waitForSelector('.int-mcpi__hits .int-mcpi__hit');
    await app.page.locator('.int-mcpi__hit', { hasText: 'Up-to-date docs for AI agents' }).click();
    await app.page.waitForFunction(() => document.querySelectorAll('.int-mcpi__line code').length === 3);
    const previewed = await app.page.locator('.int-mcpi__line code').evaluateAll((els) => els.map((el) => el.textContent ?? ''));
    expect(previewed.sort()).toEqual([
      'agy mcp add context7 https://mcp.context7.com/mcp',
      'claude mcp add -s user --transport http context7 https://mcp.context7.com/mcp',
      'codex mcp add context7 --url https://mcp.context7.com/mcp',
    ]);

    // The search went to the registry's fake; the CLIs were not asked anything.
    expect(app.cli.fetches).toEqual([expect.stringMatching(/^https:\/\/registry\.modelcontextprotocol\.io\/v0\.1\/servers\?search=context7&/)]);
    expect(app.cli.runs).toEqual([]);

    // Antigravity already has a server of that name: it is skipped, and the other two are installed.
    const results = await install(3);
    expect(results).toEqual([
      expect.stringMatching(/^✓ Claude Code\s*installed/),
      expect.stringMatching(/^✓ Codex\s*installed/),
      expect.stringMatching(/^– Antigravity\s*skipped/),
    ]);
    expect(app.cli.runs.map(commandLine).sort()).toEqual(previewed.filter((line) => !line.startsWith('agy ')).sort());
    expect(app.cli.runs.every((call) => call.args[0] === 'mcp' && call.args[1] === 'add')).toBe(true);

    await closeAddDialog();
    await expect.poll(tileCount, { timeout: 10_000 }).toContain(': 2');
  });

  it('removes what it installed through the CLI, and only that', async () => {
    await open(app, 'integrations/mcp-codex', '.int-mcpi-mark');
    const rows = await app.page.locator('.int-mcp__table tbody tr').evaluateAll((els) => els.map((el) => ({ name: el.querySelector('.int-mcp__name')?.textContent, marked: Boolean(el.querySelector('.int-mcpi-mark')), remove: Boolean(el.querySelector('.int-mcpi-row__remove')) })));
    // Only the server Orqestria installed is marked and can be removed; the person's own are not.
    expect(rows.filter((row) => row.marked)).toEqual([{ name: 'context7', marked: true, remove: true }]);
    expect(rows.filter((row) => row.remove).map((row) => row.name)).toEqual(['context7']);

    const before = app.cli.runs.length;
    await app.page.locator('.int-mcpi-row__remove').click();
    await app.page.waitForSelector('dialog.delete-confirm-overlay[open]');
    // Asking does not run anything.
    expect(app.cli.runs).toHaveLength(before);
    await app.page.locator('.dc-btn-delete').click();
    await app.page.waitForSelector('.int-mcpi-mark', { state: 'detached' });
    expect(app.cli.runs.slice(before).map(commandLine)).toEqual(['codex mcp remove context7']);
    await expect.poll(() => app.page.locator('.int-mcpi-row__notice').textContent(), { timeout: 10_000 }).toContain('Removed context7 from Codex');

    await open(app, 'integrations', INTEGRATIONS_READY);
    expect(await tileCount()).toContain(': 1');
  });

  it('sends a typed secret to the CLI once, and shows and keeps it nowhere', async () => {
    await openAddDialog();
    await app.page.locator('[data-field="name"]').fill('secret-demo');
    await app.page.locator('[data-field="url"]').fill('https://secret-demo.example.test/mcp');
    await app.page.locator('.int-mcpi__add-row').first().click();
    await app.page.locator('.int-mcpi__row-name').fill('Authorization');
    await app.page.locator('.int-mcpi__row-value').fill(`Bearer ${SECRET}`);
    // Claude Code only: Codex takes no headers, and Antigravity is left out of this one.
    await app.page.locator('.int-mcpi__cli[value="codex"]').uncheck();
    await app.page.locator('.int-mcpi__cli[value="antigravity"]').uncheck();
    await app.page.waitForFunction(() => document.querySelectorAll('.int-mcpi__line code').length === 1);
    await app.page.waitForSelector('.int-mcpi__preview[aria-busy="false"]');

    const preview = await app.page.locator('.int-mcpi__line code').textContent();
    expect(preview).toContain('••••');
    expect(preview).not.toContain(SECRET);
    // The secret is in a password input and nowhere in the page's text.
    expect(await app.page.locator('.int-mcpi__row-value').getAttribute('type')).toBe('password');

    const before = app.cli.runs.length;
    await install(1);
    const runs = app.cli.runs.slice(before);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.args).toEqual(['mcp', 'add', '-s', 'user', '--transport', 'http', 'secret-demo', 'https://secret-demo.example.test/mcp', '-H', `Authorization: Bearer ${SECRET}`]);
    expect(await app.page.evaluate(() => document.documentElement.outerHTML)).not.toContain(SECRET);

    await closeAddDialog();
    expect(await app.page.evaluate(() => document.documentElement.outerHTML)).not.toContain(SECRET);
    // Not in the database either: not the installs, not the events, not any other table.
    const tables = app.rt.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
    const dump = JSON.stringify(tables.map(({ name }) => app.rt.db.prepare(`SELECT * FROM "${name}"`).all()));
    expect(dump).toContain('secret-demo');
    expect(dump).not.toContain(SECRET);
  });
});
