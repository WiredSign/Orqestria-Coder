import { afterEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import type { ImageEngine, ImageJobResult } from '../src/images/engine.ts';
import { ProviderHealthService } from '../src/providerHealth.ts';
import { DocumentService } from '../src/documents/service.ts';
import type { Runtime } from '../src/runtime.ts';
import { fakeListModels, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const runtimes: Runtime[] = [];
afterEach(() => { for (const rt of runtimes.splice(0)) rt.close(); });
async function setup(imageEngine?: ImageEngine) {
  const dir = scratchDir();
  const providers = new ProviderHealthService({ cwd: dir, probeFn: async adapter => ({ provider: adapter.id, installed: true, version: 'test', auth: { state: 'logged_in', method: 'ChatGPT', source: 'test' } }), listModelsFn: fakeListModels! });
  const rt = makeRuntime(dir, {}, { providers, ...(imageEngine ? { imageEngine } : {}) }); runtimes.push(rt);
  await rt.providers.get();
  const repo = await makeRepo(dir); const project = await rt.projects.register({ repoPath: repo, name: 'PDF tests' }, 'test');
  const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Report' }, 'test');
  const service = new DocumentService({ db: rt.db, settings: rt.settings, events: rt.events, attachments: rt.attachments, images: rt.images, knowledge: rt.knowledge, root: join(dir, 'documents') });
  const ctx = { projectId: project.id, owner: { type: 'work_item' as const, workItemId: item.id }, cwd: repo, agentId: 'agent-iris', agentName: 'Iris', mode: 'read_only' as const, readOnly: false };
  const run = service.mint(ctx);
  const call = (input: unknown) => service.call(run.token, input);
  return { rt, repo, project, item, service, ctx, run, call };
}
const render = { action: 'render', title: 'Árvíztűrő report', sources: { 'main.typ': '#set text(font: "Source Sans 3")\n= Revenue\nVerified 42' }, requirements: { requiredText: ['Verified 42'], source: 'User acceptance' } };

describe('PDF Studio owner-scoped document lifecycle', () => {
  it('uses the existing image integration for a cover while the example report keeps native data and text', async () => {
    const prompt = 'A fictional stone arch, warm light, plain headline band. No text or logos.';
    const f = await setup({ generate: async job => {
      expect(job).toMatchObject({ prompt, shape: 'landscape', count: 1, references: [], transparent: false });
      return { images: [{ path: resolve(import.meta.dirname, '../../../docs/examples/pdf-studio/hero.png'), mime: 'image/png' }], missing: 0, failure: null, message: null, dispose: async () => undefined };
    } });
    const help = await f.call({ action: 'help', topic: 'posters' });
    const art = await f.call({ action: 'asset', name: 'cover.png', generate: { prompt, shape: 'landscape' } });
    const generated = f.rt.attachments.forOwner('work_item', f.item.id);
    expect(generated).toHaveLength(1);
    expect(f.rt.images.generatedIds([generated[0]!.id])).toEqual(new Set([generated[0]!.id]));
    const doc = await f.call({ action: 'render', title: 'Poster craft report', sources: { 'main.typ': help.examples['poster-report.typ'] }, assets: { 'images/hero.png': art.assetId } });
    expect(doc.checks.preview).toBe('pass');
    expect(doc.pageCount).toBe(3);
    const native = (index: number) => doc.pages[index].text.replace(/\s+/g, ' ');
    expect(native(0)).toContain('Tér és');
    expect(native(1)).toContain('Időszak');
    expect(native(1)).toContain('Adatminőség');
    for (const value of ['20', '38', '31', '52']) expect(native(1)).toContain(value);
    expect(native(2)).toContain('AI-illusztráció');
    const inspected = await f.call({ action: 'inspect', documentId: doc.documentId, revision: doc.revision, pages: [1, 2, 3] });
    expect(inspected.images).toHaveLength(3);
  }, 45_000);
  it('stops image publication when a document run is revoked during generation', async () => {
    let started!: () => void; const began = new Promise<void>(resolve => { started = resolve; });
    let finish!: (result: ImageJobResult) => void; const result = new Promise<ImageJobResult>(resolve => { finish = resolve; });
    let signal: AbortSignal | undefined;
    const f = await setup({ generate: async job => { signal = job.signal; started(); return result; } });
    const path = join(f.repo, 'generated.png'); await writeFile(path, Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex'));
    const pending = expect(f.call({ action: 'asset', name: 'generated.png', generate: { prompt: 'A landscape illustration' } })).rejects.toMatchObject({ code: 'unauthorized' });
    await began; f.run.release();
    finish({ images: [{ path, mime: 'image/png' }], missing: 0, failure: null, message: null, dispose: async () => undefined });
    await pending;
    expect(f.rt.attachments.forOwner('work_item', f.item.id)).toEqual([]);
    expect(signal?.aborted).toBe(true);
  });

  it('delivers a supported source archive above 10 MiB into its chat reply', async () => {
    const f = await setup(); const conversationId = randomUUID(); const messageId = randomUUID(); const at = new Date().toISOString();
    f.rt.db.prepare('INSERT INTO chat_conversations(id,project_id,title,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?)').run(conversationId, f.project.id, 'PDF chat', 'test', at, at);
    f.rt.db.prepare('INSERT INTO chat_messages(id,conversation_id,role,author,status,created_at) VALUES(?,?,?,?,?,?)').run(messageId, conversationId, 'assistant', 'test', 'running', at);
    const run = f.service.mint({ ...f.ctx, owner: { type: 'chat_reply', conversationId, messageId } });
    const call = (request: unknown) => f.service.call(run.token, request);
    const bytes = Buffer.alloc(12 * 1024 * 1024); Buffer.from('89504e470d0a1a0a', 'hex').copy(bytes);
    await writeFile(join(f.repo, 'photo.png'), bytes);
    const asset = await call({ action: 'asset', name: 'photo.png', path: 'photo.png' });
    const doc = await call({ ...render, assets: { 'photo.png': asset.assetId } });
    const sent = await call({ action: 'deliver', documentId: doc.documentId, revision: doc.revision, stage: 'draft' });
    expect(f.rt.attachments.forOwner('chat_message', messageId)).toHaveLength(2);
    expect((await f.rt.attachments.content(sent.source.id)).bytes.length).toBeGreaterThan(10 * 1024 * 1024);
    const event = f.rt.db.prepare("SELECT payload FROM events WHERE type='documents.delivered' ORDER BY id DESC LIMIT 1").get() as { payload: string };
    expect(JSON.parse(event.payload)).toMatchObject({ conversationId, messageId });
  }, 45_000);
  it('creates, inspects and idempotently delivers a real PDF and editable source ZIP from a read-only run', async () => {
    const f = await setup();
    const doc = await f.call(render);
    expect(doc.revision).toBe(1);
    expect(doc.checks.requiredText).toBe('pass');
    await expect(f.call({ action: 'deliver', documentId: doc.documentId, revision: 1 })).rejects.toMatchObject({ code: 'conflict' });
    const inspected = await f.call({ action: 'inspect', documentId: doc.documentId, revision: 1, pages: [1] });
    expect(inspected.images).toHaveLength(1);
    const input = { action: 'deliver', documentId: doc.documentId, revision: 1, review: { pages: [1], content: 'Compared the value 42 with the supplied source.', visual: 'Checked the rendered page: labels, accents and margins are legible.' } };
    const delivered = await f.call(input);
    const again = await f.call(input);
    expect(again.pdf.id).toBe(delivered.pdf.id);
    expect(f.rt.attachments.forOwner('work_item', f.item.id)).toHaveLength(2);
    expect((await f.rt.attachments.content(delivered.pdf.id)).bytes.subarray(0, 5).toString()).toBe('%PDF-');
    expect((await f.rt.attachments.content(delivered.source.id)).bytes.subarray(0, 2).toString()).toBe('PK');
    await f.rt.attachments.detachFromWorkItem(f.item.id, delivered.pdf.id, 'test');
    expect(f.rt.attachments.forOwner('work_item', f.item.id)).toHaveLength(1);
    f.rt.db.prepare('UPDATE attachments SET created_at=? WHERE id=?').run('2020-01-01T00:00:00.000Z', delivered.pdf.id);
    await f.rt.attachments.sweep();
    const restored = await f.call(input);
    expect(restored.pdf.id).toBe(delivered.pdf.id);
    expect(f.rt.attachments.forOwner('work_item', f.item.id)).toHaveLength(2);
    expect(await readFile(join(f.repo, 'README.md'), 'utf8')).toBe('# test repository\n');
  }, 45_000);

  it('preserves a previous successful revision after compile failure and rejects stale edits and stale review', async () => {
    const f = await setup(); const doc = await f.call(render);
    await expect(f.call({ ...render, documentId: doc.documentId, expectedRevision: 1, sources: { 'main.typ': '#bad()' } })).rejects.toMatchObject({ code: 'validation_error' });
    await f.call({ action: 'inspect', documentId: doc.documentId, revision: 1, pages: [1] });
    const next = await f.call({ ...render, documentId: doc.documentId, expectedRevision: 1 });
    expect(next.revision).toBe(2);
    await expect(f.call({ ...render, documentId: doc.documentId, expectedRevision: 1 })).rejects.toMatchObject({ code: 'conflict' });
    await expect(f.call({ action: 'deliver', documentId: doc.documentId, revision: 2, review: { pages: [1], content: 'Checked', visual: 'Checked' } })).rejects.toMatchObject({ code: 'conflict' });
  }, 45_000);

  it('enforces ownership, reviewer permissions, token revocation and the integration switch', async () => {
    const f = await setup(); const doc = await f.call(render);
    const other = f.rt.workItems.create({ projectId: f.project.id, type: 'task', title: 'Other' }, 'test');
    const foreign = f.service.mint({ ...f.ctx, owner: { type: 'work_item', workItemId: other.id } });
    await expect(f.service.call(foreign.token, { action: 'inspect', documentId: doc.documentId, revision: 1 })).rejects.toMatchObject({ code: 'unauthorized' });
    const reviewer = f.service.mint({ ...f.ctx, readOnly: true });
    await expect(f.service.call(reviewer.token, render)).rejects.toMatchObject({ code: 'unauthorized' });
    expect((await f.service.call(reviewer.token, { action: 'inspect', documentId: doc.documentId, revision: 1 })).revision).toBe(1);
    f.run.release(); await expect(f.call({ action: 'help' })).rejects.toMatchObject({ code: 'unauthorized' });
    f.service.update(false, 'test');
    await expect(f.service.call(reviewer.token, { action: 'help' })).rejects.toMatchObject({ code: 'unauthorized' });
  }, 45_000);

  it('keeps required-text failures visible and permits only explicit draft delivery', async () => {
    const f = await setup(); const doc = await f.call({ ...render, requirements: { requiredText: ['Missing 99'], source: 'User acceptance' } });
    expect(doc.checks.requiredText).toBe('fail');
    await f.call({ action: 'inspect', documentId: doc.documentId, revision: 1 });
    await expect(f.call({ action: 'deliver', documentId: doc.documentId, revision: 1, review: { pages: [1], content: 'Missing data', visual: 'Checked' } })).rejects.toMatchObject({ code: 'conflict' });
    const draft = await f.call({ action: 'deliver', documentId: doc.documentId, revision: 1, stage: 'draft' });
    expect(draft.stage).toBe('draft'); expect(draft.checks.requiredText).toBe('fail');
  }, 45_000);

  it('accepts an owned SVG asset and rejects an asset from another work item', async () => {
    const f = await setup();
    const asset = await f.call({ action: 'asset', name: 'diagram.svg', svg: '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><circle cx="50" cy="50" r="30" fill="blue"/></svg>' });
    const doc = await f.call({ ...render, assets: { 'diagram.svg': asset.assetId }, sources: { 'main.typ': '#image("diagram.svg", width: 40mm)' }, requirements: undefined });
    expect(doc.checks.assets).toBe('pass');
    const other = f.rt.workItems.create({ projectId: f.project.id, type: 'task', title: 'Other' }, 'test');
    const run = f.service.mint({ ...f.ctx, owner: { type: 'work_item', workItemId: other.id } });
    await expect(f.service.call(run.token, { ...render, assets: { 'diagram.svg': asset.assetId } })).rejects.toMatchObject({ code: 'unauthorized' });
    await expect(f.call({ action: 'asset', name: 'x.svg', svg: '<svg><image href="https://example.com/a.png"/></svg>' })).rejects.toMatchObject({ code: 'validation_error' });
  }, 45_000);
});
