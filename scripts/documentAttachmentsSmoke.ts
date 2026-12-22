/** Real MCP attachment flow in a new retained fixture. --serve accepts "attach" on stdin for live Hub checks. */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { AddressInfo } from 'node:net';
import { makeRepo, makeRuntime, scratchDir } from '../packages/server/test/helpers.ts';
import { createHttpServer } from '../packages/server/src/http.ts';
import { loadOrCreateToken } from '../packages/server/src/auth.ts';
import { compileDocument } from '../packages/server/src/documents/engine.ts';

const output = resolve(process.argv[2] ?? '/private/tmp/orqestria-pdf-attachments');
await mkdir(output, { recursive: true });
const fixture = scratchDir(); const rt = makeRuntime(fixture); const repo = await makeRepo(fixture);
const project = await rt.projects.register({ repoPath: repo, name: 'PDF csatolások — teszt' }, 'smoke');
const task = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Prospektus és vezetői riport' }, 'smoke');
const conversationId = randomUUID(), messageId = randomUUID(), at = new Date().toISOString();
rt.db.prepare('INSERT INTO chat_conversations(id,project_id,title,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?)').run(conversationId, project.id, 'PDF megosztás ellenőrzése', 'smoke', at, at);
rt.db.prepare('INSERT INTO chat_messages(id,conversation_id,role,author,content,status,created_at) VALUES(?,?,?,?,?,?,?)').run(messageId, conversationId, 'assistant', 'PDF Stúdió', 'A prospektust ehhez a beszélgetéshez, a feladathoz és a tudásbázishoz is csatolom.', 'running', at);
const sourcePath = process.env.PDF_SMOKE_SOURCE;
const pdf = sourcePath ? await readFile(sourcePath) : (await compileDocument({ entry: 'main.typ', sources: { 'main.typ': '#set text(font: "Source Sans 3")\n= PDF csatolások\nAgent Hub · Feladat · Tudásbázis\n\nEz a dokumentum a csatolási folyamat ellenőrzésére készült.' } })).pdf;
await writeFile(join(repo, 'Prospektus.pdf'), pdf);
const server = createHttpServer(rt, { token: loadOrCreateToken(rt.config.tokenPath), uiDir: resolve(import.meta.dirname, '../packages/ui/dist') });
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const run = rt.documents.mint({ projectId: project.id, cwd: repo, owner: { type: 'chat_reply', conversationId, messageId }, agentId: 'smoke', agentName: 'PDF Stúdió', mode: 'read_only', readOnly: false });
let next = 0; let attachmentId: string | undefined;
async function call(args: object) {
  const response = await fetch(`${url}/api/mcp/documents`, { method: 'POST', headers: { Authorization: `Bearer ${run.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++next, method: 'tools/call', params: { name: 'document_studio', arguments: args } }) });
  const reply = await response.json() as any;
  if (!response.ok || reply.error || reply.result?.isError) throw new Error(JSON.stringify(reply));
  return reply.result.structuredContent;
}
async function attach() {
  const shown = await call({ action: 'attach', ...(attachmentId ? { attachmentId } : { path: 'Prospektus.pdf' }), target: { type: 'chat' } });
  attachmentId = shown.attachment.id;
  await call({ action: 'attach', attachmentId, target: { type: 'work_item', workItemId: task.id } });
  const saved = await call({ action: 'attach', attachmentId, target: { type: 'knowledge', title: 'Orqestria prospektus', summary: 'Képes kiadvány a PDF Stúdió bemutatásához. A dokumentum demonstrációs tartalmat és AI-illusztrációt tartalmaz. Az eredeti PDF a feladathoz és az Agent Hub válaszához is csatolva van.' } });
  const evidence = { url: `${url}/app/#hub`, fixture, projectId: project.id, workItemId: task.id, conversationId, messageId, attachmentId, knowledgeDocumentId: saved.knowledgeDocument.id };
  await writeFile(join(output, 'browser.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
}
try {
  if (process.argv.includes('--serve')) {
    console.log(`Review UI: ${url}/app/#hub — enter attach to publish through MCP`);
    const lines = createInterface({ input: process.stdin });
    process.once('SIGTERM', () => lines.close());
    for await (const line of lines) if (line.trim() === 'attach') await attach();
  } else await attach();
} finally { run.release(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); rt.close(); }
