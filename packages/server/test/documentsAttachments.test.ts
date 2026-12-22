import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { mkdir, writeFile, symlink } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';
import { compileDocument } from '../src/documents/engine.ts';
import { createHttpServer } from '../src/http.ts';
import { loadOrCreateToken } from '../src/auth.ts';

let pdf: Buffer;
beforeAll(async () => { pdf = (await compileDocument({ entry: 'main.typ', sources: { 'main.typ': '= Quarterly report\nRevenue: 42.' } })).pdf; });
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); });
async function setup() {
  const dir = scratchDir(); const rt = makeRuntime(dir); const repo = await makeRepo(dir);
  const project = await rt.projects.register({ repoPath: repo, name: 'PDF attachments' }, 'test');
  const task = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Report task' }, 'test');
  const conversationId = randomUUID(), messageId = randomUUID(), at = new Date().toISOString();
  rt.db.prepare('INSERT INTO chat_conversations(id,project_id,title,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?)').run(conversationId, project.id, 'Report chat', 'test', at, at);
  rt.db.prepare('INSERT INTO chat_messages(id,conversation_id,role,author,status,created_at) VALUES(?,?,?,?,?,?)').run(messageId, conversationId, 'assistant', 'Iris', 'running', at);
  const owner = { type: 'chat_reply' as const, conversationId, messageId };
  const ctx = { projectId: project.id, cwd: repo, owner, agentId: 'agent-iris', agentName: 'Iris', mode: 'read_only' as const, readOnly: false };
  const run = rt.documents.mint(ctx); const apiToken = loadOrCreateToken(rt.config.tokenPath);
  const uiDir = join(dir, 'ui'); await mkdir(join(uiDir, 'app'), { recursive: true });
  await writeFile(join(uiDir, 'app/index.html'), '<!doctype html><title>PDF test</title>');
  await writeFile(join(uiDir, 'worker.mjs'), 'export {};');
  await writeFile(join(uiDir, 'decoder.wasm'), Buffer.from([0, 97, 115, 109]));
  const server = createHttpServer(rt, { token: apiToken, uiDir });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => { run.release(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); rt.close(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (input: object) => {
    const response = await fetch(`${url}/api/mcp/documents`, { method: 'POST', headers: { Authorization: `Bearer ${run.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'document_studio', arguments: input } }) });
    const body = await response.json() as any; expect(body.result?.isError, JSON.stringify(body)).not.toBe(true); return body.result.structuredContent;
  };
  await writeFile(join(repo, 'report.pdf'), pdf);
  return { rt, repo, dir, project, task, owner, ctx, run, url, apiToken, call };
}

describe('PDF attachment destinations through MCP', () => {
  it('serves the local PDF worker and decoder with executable MIME types and permits only Wasm compilation', async () => {
    const f = await setup();
    const page = await fetch(`${f.url}/app/`);
    expect(page.headers.get('content-security-policy')).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(page.headers.get('content-security-policy')).not.toContain("'unsafe-eval'");
    expect((await fetch(`${f.url}/worker.mjs`)).headers.get('content-type')).toContain('text/javascript');
    expect((await fetch(`${f.url}/decoder.wasm`)).headers.get('content-type')).toBe('application/wasm');
  });
  it('imports a project PDF into the current Hub reply and links the same bytes to a selected task without duplicates', async () => {
    const f = await setup();
    const shown = await f.call({ action: 'attach', path: 'report.pdf', target: { type: 'chat' } });
    expect(f.rt.chat.get(f.owner.conversationId).messages[0]?.attachments.map(a => a.id)).toEqual([shown.attachment.id]);
    const input = { action: 'attach', attachmentId: shown.attachment.id, target: { type: 'work_item', workItemId: f.task.id } };
    await f.call(input); await f.call(input);
    expect(f.rt.attachments.forOwner('work_item', f.task.id).map(a => a.id)).toEqual([shown.attachment.id]);
    expect((await f.rt.attachments.content(shown.attachment.id)).bytes).toEqual(pdf);
    const event = f.rt.db.prepare("SELECT payload FROM events WHERE type='documents.attached' ORDER BY id LIMIT 1").get() as { payload: string };
    expect(JSON.parse(event.payload)).toMatchObject({ conversationId: f.owner.conversationId, messageId: f.owner.messageId });
  });

  it('publishes a searchable knowledge note, preserves the PDF after chat detachment, and never overwrites a human edit on retry', async () => {
    const f = await setup();
    const shown = await f.call({ action: 'attach', path: 'report.pdf', target: { type: 'chat' } });
    const input = { action: 'attach', attachmentId: shown.attachment.id, target: { type: 'knowledge', title: 'Quarterly findings', summary: 'Quarterly revenue reached 42 in the supplied report.' } };
    const published = await f.call(input);
    const detail = await (await fetch(`${f.url}/api/knowledge/${published.knowledgeDocument.id}`, { headers: { Authorization: `Bearer ${f.apiToken}` } })).json() as any;
    expect(detail.attachments.map((a: any) => a.id)).toEqual([shown.attachment.id]);
    expect(f.rt.knowledge.search(f.project.id, 'Quarterly').some(hit => hit.document.id === published.knowledgeDocument.id)).toBe(true);
    f.rt.knowledge.humanEdit(published.knowledgeDocument.id, { expectedVersion: 1, content: 'Human-reviewed: use the revised interpretation.' }, 'person');
    await f.rt.attachments.release('chat_message', [f.owner.messageId]);
    f.rt.db.prepare('UPDATE attachments SET created_at=? WHERE id=?').run('2020-01-01T00:00:00Z', shown.attachment.id);
    await f.rt.attachments.sweep();
    const again = await f.call(input);
    expect(again.knowledgeDocument.id).toBe(published.knowledgeDocument.id);
    expect(f.rt.knowledge.revisions(published.knowledgeDocument.id)[0]?.content).toBe('Human-reviewed: use the revised interpretation.');
    const taskRun = f.rt.documents.mint({ ...f.ctx, owner: { type: 'work_item', workItemId: f.task.id } });
    const available = await f.rt.documents.call(taskRun.token, { action: 'help' });
    expect(available.pdfs.some((file: any) => file.id === shown.attachment.id)).toBe(true);
    await f.rt.documents.call(taskRun.token, { action: 'attach', attachmentId: shown.attachment.id, target: { type: 'work_item', workItemId: f.task.id } });
    await expect(f.rt.documents.call(taskRun.token, { action: 'attach', attachmentId: shown.attachment.id, target: { type: 'chat' } })).rejects.toMatchObject({ code: 'unauthorized' });
    taskRun.release();
    await f.call({ action: 'attach', attachmentId: shown.attachment.id, target: { type: 'chat' } });
    expect((await f.rt.attachments.content(shown.attachment.id)).bytes).toEqual(pdf);
  });

  it('rejects foreign sources and destinations, escaped project files, invalid PDFs, ambiguous inputs and reviewer writes', async () => {
    const f = await setup(); const otherRepo = await makeRepo(f.dir, 'other');
    const other = await f.rt.projects.register({ repoPath: otherRepo, name: 'Other project' }, 'test');
    const foreignTask = f.rt.workItems.create({ projectId: other.id, type: 'task', title: 'Foreign' }, 'test');
    const foreign = await f.rt.attachments.upload(other.id, { name: 'secret.pdf', mime: 'application/pdf', bytes: pdf, workItemId: foreignTask.id }, 'test');
    const call = (request: object) => f.rt.documents.call(f.run.token, { action: 'attach', target: { type: 'chat' }, ...request });
    const privateFile = await f.rt.attachments.upload(f.project.id, { name: 'private-task.pdf', mime: 'application/pdf', bytes: pdf, workItemId: f.task.id }, 'test');
    await expect(call({ attachmentId: privateFile.id })).rejects.toMatchObject({ code: 'unauthorized' });
    await expect(call({ attachmentId: foreign.id })).rejects.toMatchObject({ code: 'unauthorized' });
    await expect(call({ path: 'report.pdf', target: { type: 'work_item', workItemId: foreignTask.id } })).rejects.toMatchObject({ code: 'unauthorized' });
    await writeFile(join(otherRepo, 'secret.pdf'), pdf); await symlink(join(otherRepo, 'secret.pdf'), join(f.repo, 'escape.pdf'));
    await expect(call({ path: 'escape.pdf' })).rejects.toMatchObject({ code: 'unauthorized' });
    await writeFile(join(f.repo, 'invalid.pdf'), 'not a PDF');
    await expect(call({ path: 'invalid.pdf' })).rejects.toMatchObject({ code: 'validation_error' });
    await expect(call({ path: 'report.pdf', attachmentId: foreign.id })).rejects.toMatchObject({ code: 'validation_error' });
    const reviewer = f.rt.documents.mint({ ...f.ctx, readOnly: true });
    await expect(f.rt.documents.call(reviewer.token, { action: 'attach', path: 'report.pdf', target: { type: 'chat' } })).rejects.toMatchObject({ code: 'unauthorized' });
    reviewer.release();
    expect(f.rt.attachments.forOwner('work_item', foreignTask.id).map(a => a.id)).toEqual([foreign.id]);
    expect(f.rt.attachments.forOwner('chat_message', f.owner.messageId)).toEqual([]);
  });

  it('keeps a PDF imported for another task available to this run for subsequent destinations', async () => {
    const f = await setup();
    const imported = await f.call({ action: 'attach', path: 'report.pdf', target: { type: 'work_item', workItemId: f.task.id } });
    await f.call({ action: 'attach', attachmentId: imported.attachment.id, target: { type: 'chat' } });
    expect(f.rt.attachments.forOwner('chat_message', f.owner.messageId).map(a => a.id)).toEqual([imported.attachment.id]);
    f.run.release();
    await expect(f.rt.documents.call(f.run.token, { action: 'attach', attachmentId: imported.attachment.id, target: { type: 'knowledge', summary: 'Report' } })).rejects.toMatchObject({ code: 'unauthorized' });
  });

  it('reuses the same PDF and knowledge note on a path retry, including a new token, but imports changed bytes separately', async () => {
    const f = await setup();
    const request = { action: 'attach', path: 'report.pdf', target: { type: 'knowledge', summary: 'A searchable report.' } };
    const first = await f.call(request), retry = await f.call(request);
    expect(retry.attachment.id).toBe(first.attachment.id);
    expect(retry.knowledgeDocument.id).toBe(first.knowledgeDocument.id);
    const next = f.rt.documents.mint(f.ctx);
    expect((await f.rt.documents.call(next.token, request)).attachment.id).toBe(first.attachment.id);
    const changed = Buffer.concat([pdf, Buffer.from('\n% Updated document bytes\n')]);
    await writeFile(join(f.repo, 'report.pdf'), changed);
    const revision = await f.rt.documents.call(next.token, request);
    expect(revision.attachment.id).not.toBe(first.attachment.id);
    expect(revision.knowledgeDocument.id).not.toBe(first.knowledgeDocument.id);
    expect(f.rt.attachments.forKnowledgeDocument(first.knowledgeDocument.id).map(a => a.id)).toEqual([first.attachment.id]);
    next.release();
  });
});
