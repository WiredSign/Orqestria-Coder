/** Joint task approval through the real built UI and HTTP API, with deterministic model output. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { open, startApp, type App } from '../src/harness.ts';

const OUTPUT = resolve('../../.scratch/roadmap-completion-browser');
const fence = (name: string, data: unknown) => '\n```' + name + '\n' + JSON.stringify(data) + '\n```';
let app: App;
let parentId = '';
let proposedTitle = '';
const errors: string[] = [];
const results: Record<string, unknown> = {};
beforeAll(async () => {
  mkdirSync(OUTPUT, { recursive: true });
  app = await startApp({ chatScript: (request) => request.prompt.includes('Keep my selection')
    ? { answer: 'Selection kept.' }
    : request.prompt.includes('Now write the specification')
    ? { answer: 'Ready.' + fence('orqestria-task-spec', { title: proposedTitle, description: 'Save customer notes', acceptance: ['Notes persist'], lead: { agent: 'Leo' }, reviewers: [], roadmapItemIds: [], subtasks: [], askBeforeStart: true, askBeforeMerge: true, reason: '' }) }
    : { answer: 'I can build it.' + fence('orqestria-task', { title: proposedTitle, summary: 'Build customer notes', consult: [] }) + fence('orqestria-roadmap', [{ title: proposedTitle, parentId, reason: 'Requested' }]) } });
  app.page.on('pageerror', (error) => errors.push(error.message));
  app.rt.chat.updateHubSettings(app.projectId, { onTask: 'ask', planningOpinions: 0, mergeAtEnd: true }, 'browser-test');
  parentId = app.rt.roadmap.createItem({ projectId: app.projectId, parentId: null, title: 'Customers', kind: 'group', committed: true }, 'browser-test').id;
});
afterAll(async () => {
  writeFileSync(join(OUTPUT, 'results.json'), JSON.stringify({ ...results, errors }, null, 2));
  await app?.rt.chat.idle();
  await app?.rt.orchestrator.waitForIdle();
  await app?.close();
});
async function prepare(title: string) {
  proposedTitle = title;
  const sent = await app.rt.chat.send(app.projectId, { message: 'Build ' + title }, 'browser-test');
  await app.rt.chat.idle();
  const taskId = app.rt.chat.tasks.list(sent.conversation.id)[0]!.id;
  app.rt.chat.choose(taskId, 'approval', 'browser-test');
  await expect.poll(() => app.rt.chat.tasks.get(taskId).status).toBe('awaiting_start');
  await open(app, 'hub/chat/' + sent.conversation.id, '.hub-task__roadmap');
  return taskId;
}
async function approve(taskId: string) {
  await app.page.getByRole('button', { name: 'Start now', exact: true }).click();
  await expect.poll(() => app.rt.chat.tasks.get(taskId).status).not.toBe('awaiting_start');
  await app.rt.chat.idle();
  await app.rt.orchestrator.waitForIdle();
}
it('approves a checked new part and its work link in one desktop action', async () => {
  const taskId = await prepare('Customer notes');
  const choice = app.page.getByRole('checkbox', { name: 'Add to Roadmap too: Customers › Customer notes', exact: true });
  expect(await choice.isChecked()).toBe(true);
  expect(app.rt.roadmap.items(app.projectId)).toHaveLength(1);
  await app.page.screenshot({ path: join(OUTPUT, 'desktop-joint-approval.png') });
  await approve(taskId);
  const part = app.rt.roadmap.items(app.projectId).find((item) => item.title === 'Customer notes')!;
  expect(part.committed).toBe(true);
  expect(app.rt.roadmap.links(app.projectId).some((link) => link.itemId === part.id && app.rt.chat.tasks.get(taskId).workItemIds.includes(link.workItemId))).toBe(true);
  results.desktopJointApproval = true;
});
it('preserves an unchecked choice through a live refresh and starts without adding it at 375 pixels', async () => {
  await app.page.setViewportSize({ width: 375, height: 812 });
  const taskId = await prepare('Customer follow-up history and saved conversation notes');
  const choice = app.page.getByRole('checkbox', { name: /Add to Roadmap too:/ });
  await choice.uncheck();
  const parent = app.rt.roadmap.item(app.projectId, parentId);
  app.rt.roadmap.updateItem(app.projectId, parentId, { title: 'Customer management', expectedVersion: parent.version }, 'concurrent-writer');
  // A real incoming chat event rerenders the card while its selection must remain unchanged.
  await app.rt.chat.send(app.projectId, { conversationId: app.rt.chat.tasks.get(taskId).conversationId, message: 'Keep my selection' }, 'browser-test');
  await app.rt.chat.idle();
  await app.page.getByText('Selection kept.', { exact: true }).waitFor();
  expect(await choice.first().isChecked()).toBe(false);
  const size = await app.page.evaluate(() => ({ viewport: innerWidth, width: document.documentElement.scrollWidth }));
  expect(size.width).toBeLessThanOrEqual(size.viewport);
  await app.page.screenshot({ path: join(OUTPUT, 'mobile-unchecked-375.png') });
  const before = app.rt.roadmap.items(app.projectId).length;
  await approve(taskId);
  expect(app.rt.roadmap.items(app.projectId)).toHaveLength(before);
  expect(app.rt.roadmap.items(app.projectId).some((item) => item.title === proposedTitle)).toBe(false);
  results.mobileUnchecked = size;
  expect(errors).toEqual([]);
});
