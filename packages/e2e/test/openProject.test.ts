/**
 * Start & open in the installed Google Chrome, with its popup blocker on: the click opens the
 * "Starting…" tab at once, before the start request is answered, and that tab reaches the app once
 * it runs. The UI is served with `Cross-Origin-Opener-Policy: same-origin` and the app (a plain
 * Node server on another port) without it, so the tab leaves Orqestria's browsing context group
 * when it navigates there and Orqestria's handle to it goes dead. The tab must get there anyway.
 */
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { open, startApp, type App } from '../src/harness.ts';

let app: App;
beforeAll(async () => {
  app = await startApp({ popupBlocking: true });
  // Task mode copies the main checkout's `.env`, and refuses to start where git would not ignore it.
  const repo = app.rt.projects.get(app.projectId).repoPath;
  writeFileSync(join(repo, '.env'), 'APP_NAME=status\n');
  appendFileSync(join(repo, '.git', 'info', 'exclude'), '\n.env\n');
});
afterAll(async () => {
  if (!app) return;
  const { environments } = await app.rt.launch.overview(app.projectId);
  for (const env of environments) if (env.state !== 'stopped') await app.rt.launch.stopEnvironment(env.id, 'test');
  await app.close();
});

describe('Start & open', () => {
  it('opens the Starting tab inside the click and sends it to the app across the opener policy', async () => {
    const { page, context } = app;
    // The premise: Orqestria's page isolates its browsing context group.
    expect((await fetch(`${app.url}/`)).headers.get('cross-origin-opener-policy')).toBe('same-origin');
    // Held until the tab is there: a tab opened only after the answer would never appear while it waits.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let startSent = false;
    await page.route('**/launch/start', async (route) => {
      startSent = true;
      await held;
      await route.continue();
    });

    await open(app, 'board', '.kanban-card');
    await page.click('.open-project__main');
    const start = page.locator('dialog.launch [data-action="start"]');
    await expect.poll(() => start.isEnabled(), { timeout: 30_000 }).toBe(true);

    const popup = context.waitForEvent('page', { timeout: 10_000 });
    await start.click();
    const tab: Page = await popup;
    expect(startSent).toBe(true);
    await expect.poll(() => tab.title()).toBe('Starting…');
    expect(await tab.textContent('h1')).toBe('Starting…');

    release();
    await tab.waitForURL(/^http:\/\/localhost:\d+\/$/, { timeout: 120_000 });
    await expect.poll(() => tab.textContent('body')).toBe('ok');
    // The app cannot reach back into Orqestria.
    expect(await tab.evaluate(() => window.opener)).toBeNull();
    // The tab is the one the click opened, now showing the app, not a second one.
    expect(context.pages()).toHaveLength(2);

    const { environments } = await app.rt.launch.overview(app.projectId);
    expect(environments.find((env) => env.state === 'running')?.url).toBe(tab.url().replace(/\/$/, ''));
  });
});
