/**
 * Accessibility audit (MASTER-PRD: "Preserve existing aesthetics; add accessibility/reduced
 * motion"; ENGINEERING.md tests: reduced-motion and keyboard navigation). axe-core runs in the
 * real Chrome on every page and the main dialogs; serious and critical WCAG 2.x A/AA
 * violations fail the test. The full result is written to report/a11y.json.
 */
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { E2E_DIR, open, startApp, type App } from '../src/harness.ts';

const require = createRequire(import.meta.url);
const AXE = readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');

interface Violation {
  id: string;
  impact: string | null;
  help: string;
  nodes: Array<{ target: string[]; failureSummary?: string }>;
}

let app: App;
beforeAll(async () => {
  app = await startApp();
});
afterAll(async () => {
  await app?.close();
});

async function audit(): Promise<Violation[]> {
  // Evaluated over the DevTools protocol: the app's CSP (script-src 'self') rightly blocks inline scripts.
  await app.page.evaluate(AXE);
  return app.page.evaluate(async () => {
    const axe = (window as unknown as { axe: { run: (ctx: Document, opts: unknown) => Promise<{ violations: Violation[] }> } }).axe;
    const result = await axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] }, resultTypes: ['violations'] });
    return result.violations.map((v) => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.slice(0, 25).map((n) => ({ target: n.target, failureSummary: n.failureSummary })) }));
  });
}

const scenarios: Array<{ name: string; go: () => Promise<void> }> = [
  { name: 'board', go: () => open(app, 'board', '.kanban-card') },
  { name: 'project switcher open', go: async () => {
    await open(app, 'board', '.kanban-card');
    await app.page.locator('#project-switcher button').first().click();
    await app.page.waitForTimeout(200);
  } },
  { name: 'work item modal', go: async () => {
    await open(app, 'board', '.kanban-card');
    await app.page.locator('.kanban-card', { hasText: 'Cache the build status' }).click();
    await app.page.waitForSelector('.task-modal[open] .td-meta');
    await app.page.waitForSelector('.task-modal[open] .td-comments > *');
  } },
  { name: 'work item modal: status menu', go: async () => {
    await app.page.locator('.task-modal .td-status').click();
    await app.page.waitForSelector('.task-modal .td-menu:not([hidden])');
  } },
  { name: 'work item modal: agent allocation', go: async () => {
    await app.page.keyboard.press('Escape');
    await app.page.locator('.task-modal .td-meta__value.is-editable').first().click();
    await app.page.locator('.td-alloc [role="radio"]', { hasText: 'Manual' }).click();
    await app.page.locator('.td-alloc .skill-add-button').first().click();
    await app.page.waitForSelector('#td-lead-picker:not([hidden])');
  } },
  { name: 'work item modal: activity', go: async () => {
    await app.page.locator('.td-alloc button', { hasText: 'Cancel' }).click();
    await app.page.getByRole('tab', { name: 'Activity' }).click();
    await app.page.waitForSelector('.td-activity .attempt');
  } },
  { name: 'work item modal: git', go: async () => {
    await app.page.getByRole('tab', { name: 'Git' }).click();
    await app.page.waitForSelector('.git-branch');
  } },
  // New task (the sidebar's main button, and the board's) opens the work item modal on a draft.
  { name: 'new work item draft', go: async () => {
    await open(app, 'board', '.kanban-card');
    await app.page.locator('#sidebar-new-task').click();
    await app.page.waitForSelector('.task-modal--create[open] .td-create:not([hidden])');
  } },
  { name: 'register project: folder browser', go: async () => {
    await open(app, 'board', '.kanban-card');
    await app.page.locator('#project-switcher button').first().click();
    await app.page.getByRole('button', { name: /New project/ }).click();
    await app.page.waitForSelector('#project-dialog[open]');
    await app.page.getByRole('button', { name: 'Existing Folder' }).click();
    await app.page.locator('#project-browse').click();
    await app.page.waitForSelector('dialog.folder-picker .folder-picker__status:not(:empty)');
  } },
  { name: 'dashboard', go: () => open(app, 'dashboard', '.dash-runs') },
  { name: 'AI team', go: () => open(app, 'team', '.team-card') },
  { name: 'agent editor: skills tab', go: async () => {
    await open(app, 'team', '.team-card');
    await app.page.locator('.team-card__configure').first().click();
    await app.page.getByRole('tab', { name: 'Skills' }).click();
    await app.page.waitForSelector('dialog[open] .assign-form');
  } },
  { name: 'knowledge base', go: () => open(app, 'knowledge', '.kb-row') },
  { name: 'knowledge document', go: async () => {
    await open(app, 'knowledge', '.kb-row');
    await app.page.locator('.kb-row', { hasText: 'Service architecture' }).click();
    await app.page.waitForSelector('.kb-doc');
  } },
  { name: 'skills with details', go: async () => {
    await open(app, 'skills', '.kb-row');
    await app.page.locator('.kb-row').first().click();
    await app.page.waitForSelector('.skill-detail');
  } },
  { name: 'integrations', go: async () => {
    await open(app, 'integrations', '.int-tile[aria-label="Antigravity"] time');
    // Context7's tile comes right after Sentry's in the same grid, so this audit covers it.
    await app.page.waitForSelector('.int-tiles > .int-tile[aria-label="Sentry"] + .int-tile[aria-label="Context7"]');
  } },
  { name: 'integrations: MCP details', go: () => open(app, 'integrations/mcp-claude-code', '.int-mcp__table') },
  // The "Add MCP server" tile opens the add dialog; the registry (the harness's fake) fills its form.
  { name: 'integrations: add dialog', go: async () => {
    await open(app, 'integrations', '.int-tile[aria-label="Antigravity"] time');
    await app.page.locator('.int-mcpi-tile__open').click();
    await app.page.waitForSelector('dialog.int-mcpi[open] .int-mcpi__preview[aria-busy="false"]');
  } },
  { name: 'integrations: add dialog filled from the registry', go: async () => {
    await app.page.locator('.int-mcpi__query').fill('context7');
    await app.page.locator('.int-mcpi__find button').click();
    await app.page.waitForSelector('.int-mcpi__hits .int-mcpi__hit');
    // The hit with two ways to run (remote, npm) shows its options.
    await app.page.locator('.int-mcpi__hit', { hasText: 'Up-to-date docs for AI agents' }).click();
    await app.page.waitForSelector('.int-mcpi__options:not([hidden])');
    await app.page.waitForSelector('.int-mcpi__preview[aria-busy="false"] .int-mcpi__line code');
  } },
  // Installs into Claude Code and Codex (the fakes record the commands); Antigravity already has a server of that name.
  { name: 'integrations: add dialog with the result', go: async () => {
    await app.page.locator('.int-mcpi__actions .cai-button--dark').click();
    await app.page.waitForFunction(() => document.querySelectorAll('.int-mcpi__result-line').length === 3);
  } },
  { name: 'integrations: tile that counts the install', go: async () => {
    await app.page.locator('.int-mcpi__actions button').first().click();
    await app.page.waitForSelector('dialog.int-mcpi', { state: 'detached' });
    await app.page.waitForFunction(() => document.querySelector('.int-mcpi-tile .int-tile__detail')?.textContent?.includes('2'));
  } },
  { name: 'integrations: MCP details with an installed server', go: async () => {
    await open(app, 'integrations/mcp-codex', '.int-mcpi-mark');
  } },
  { name: 'integrations: remove confirmation', go: async () => {
    await app.page.locator('.int-mcpi-row__remove').click();
    await app.page.waitForSelector('dialog.delete-confirm-overlay[open]');
    await app.page.waitForTimeout(400);
  } },
  { name: 'integrations: Tools dialog with the listed tools', go: async () => {
    await app.page.locator('.dc-btn-cancel').click();
    await app.page.waitForSelector('dialog.delete-confirm-overlay', { state: 'detached' });
    await app.page.locator('.int-mcpi-row__tools[data-server="contenttrail"]').click();
    await app.page.waitForSelector('dialog.int-mcpi-tools[open] .int-mcpi-tools__load:not([disabled])');
    await app.page.locator('.int-mcpi-tools__load').click();
    await app.page.waitForSelector('.int-mcpi-tools__table');
    await app.page.waitForSelector('.int-mcpi-tools__load:not([disabled])');
  } },
  // Context7: the failure line of a tile (Sentry's tile shares it) is empty until a save is refused, so axe has nothing to judge until then.
  { name: 'integrations: Context7 tile after a refused save', go: async () => {
    await open(app, 'integrations', '.int-tile[aria-label="Antigravity"] time');
    await app.page.route('**/api/integrations/context7', (route) => route.request().method() === 'POST'
      ? route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: { code: 'conflict', message: 'The settings could not be saved because the database is busy.' } }) })
      : route.continue());
    try {
      await app.page.locator('.int-tile[aria-label="Context7"] .int-switch').click();
      await app.page.waitForSelector('.int-tile[aria-label="Context7"] .int-tile__error:not(:empty)');
    } finally {
      await app.page.unroute('**/api/integrations/context7');
    }
  } },
  { name: 'integrations: Context7 settings', go: () => open(app, 'integrations/context7', '.int-c7-settings form') },
  // Switched on and saved with a key, against the harness's fake Antigravity (its list, runner and empty home): nothing real runs.
  { name: 'integrations: Context7 settings, on with a key', go: async () => {
    await app.page.locator('.int-c7-settings .int-switch').click();
    await app.page.waitForSelector('.int-c7-settings .kb-pill--green');
    await app.page.locator('#int-c7-key').fill('ctx7sk-e2e-0123456789abcdef');
    await app.page.locator('.int-c7-settings button[type="submit"]').click();
    await app.page.waitForFunction(() => document.querySelector('.int-c7__status')?.textContent === 'Saved.');
    await app.page.waitForSelector('.int-c7-settings button[aria-label="Remove the API key"]:not([hidden])');
  } },
  { name: 'integrations: Context7 tile, on', go: async () => {
    await open(app, 'integrations', '.int-tile[aria-label="Antigravity"] time');
    await app.page.waitForSelector('.int-tile[aria-label="Context7"] .kb-pill--green');
  } },
  { name: 'workflows', go: () => open(app, 'workflows', '.wf-card') },
  { name: 'workflows: step settings with Advanced open', go: async () => {
    await open(app, 'workflows/task', '.wf-card');
    await app.page.locator('.wf-card[data-card="implementation"] .wf-card__name').click();
    await app.page.locator('.wf-insp__advanced > summary').click();
    await app.page.waitForSelector('.wf-insp__advanced[open] .wf-insp__advanced-body');
  } },
  { name: 'workflows: a knowledge step’s settings', go: async () => {
    await open(app, 'workflows/task', '.wf-card');
    await app.page.locator('.wf-plus[data-edge="0"]').focus();
    await app.page.keyboard.press('Enter');
    await app.page.locator('.wf-menu__item', { hasText: 'Knowledge review' }).click();
    await app.page.locator('.wf-card[data-card="knowledge_review"] .wf-card__name').click();
    await app.page.waitForSelector('.wf-insp [data-section="review"]');
  } },
  { name: 'knowledge document that looks outdated', go: async () => {
    // The step the scenario before added is unsaved: Discard it, or leaving the page would ask first.
    await app.page.locator('#workflow-discard').click();
    await app.page.waitForSelector('.wf-card[data-card="knowledge_review"]', { state: 'detached' });
    const doc = app.rt.knowledge.list(app.projectId).find((d) => d.title === 'Service architecture')!;
    app.rt.knowledge.flagOutdated({ documentId: doc.id, reason: 'The status now lives in src/status/index.ts', workItemId: app.ids.done!, runId: null, step: 'knowledge_review', actor: 'seed' });
    await open(app, 'knowledge', '.kb-row');
    await app.page.locator('.kb-row', { hasText: 'Service architecture' }).click();
    await app.page.waitForSelector('.kb-outdated');
  } },
  { name: 'system', go: () => open(app, 'system', '.sys-facts') },
  { name: 'git', go: () => open(app, 'git', '.git-row') },
  // The bottom panel of a development row: its card and its commits.
  { name: 'git: development panel', go: async () => {
    // On its date: the row's middle may be one of its document chips, which opens the document.
    await app.page.locator('.git-row--development .git-cell--date').first().click();
    // The list of its commits is only in a development's panel (a commit's panel has a card too).
    await app.page.waitForSelector('.git-panel .git-card__title');
    await app.page.waitForSelector('.git-panel .git-panel__commits');
  } },
  // One of its commits with a file's diff.
  { name: 'git: commit panel with a diff', go: async () => {
    await app.page.locator('.git-toggle').first().click();
    await app.page.locator('.git-row--commit').first().click();
    await app.page.locator('.git-file').first().click();
    await app.page.waitForSelector('.git-files__diff .diff');
  } },
  // A file git does not know yet gives an uncommitted row; its panel is the commit form. Last of the
  // scenarios, since the file stays in the project folder.
  { name: 'git: commit form', go: async () => {
    writeFileSync(join(app.rt.projects.get(app.projectId).repoPath, 'notes.txt'), 'Notes\n');
    await open(app, 'git', '.git-row--wip');
    await app.page.locator('.git-row--wip').click();
    await app.page.waitForSelector('.git-commit .git-commit__file');
  } },
];

describe('Accessibility (axe-core, WCAG 2.x A/AA)', () => {
  it('has no serious or critical violations on any page or dialog', async () => {
    const report: Record<string, Violation[]> = {};
    for (const scenario of scenarios) {
      await scenario.go();
      report[scenario.name] = await audit();
    }
    mkdirSync(join(E2E_DIR, 'report'), { recursive: true });
    writeFileSync(join(E2E_DIR, 'report', 'a11y.json'), JSON.stringify(report, null, 2));
    const blocking = Object.entries(report).flatMap(([name, violations]) => violations
      .filter((v) => v.impact === 'serious' || v.impact === 'critical')
      .map((v) => `${name}: ${v.id} (${v.impact}) — ${v.help} — ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`));
    expect(blocking, blocking.join('\n')).toEqual([]);
  });

  it('closes dialogs and the work item modal with Escape and returns focus', async () => {
    await open(app, 'board', '.kanban-card');
    const card = app.page.locator('.kanban-card', { hasText: 'Cache the build status' });
    await card.focus();
    await app.page.keyboard.press('Enter');
    await app.page.waitForSelector('.task-modal[open]');
    await app.page.keyboard.press('Escape');
    await app.page.waitForSelector('dialog.task-modal:not([open])', { state: 'attached' });
    expect(await app.page.evaluate(() => document.activeElement?.closest('.kanban-card')?.textContent ?? '')).toContain('Cache the build status');
    await app.page.locator('#sidebar-new-task').click();
    await app.page.waitForSelector('.task-modal--create[open]');
    await app.page.keyboard.press('Escape');
    await app.page.waitForSelector('dialog.task-modal:not([open])', { state: 'attached' });
    expect(await app.page.evaluate(() => document.activeElement?.id)).toBe('sidebar-new-task');
  });

  it('moves AI activity without animation when reduced motion is requested', async () => {
    await open(app, 'board', '.kanban-card');
    const durations = await app.page.evaluate(() => {
      const probe = document.createElement('div');
      probe.className = 'ai-cursor';
      document.body.appendChild(probe);
      const value = getComputedStyle(probe).transitionDuration;
      probe.remove();
      return { cursor: value, reduced: matchMedia('(prefers-reduced-motion: reduce)').matches };
    });
    expect(durations.reduced).toBe(true);
    expect(durations.cursor.split(',').every((d) => parseFloat(d) === 0)).toBe(true);
  });
});
