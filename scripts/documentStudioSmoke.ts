/** Real HTTP/MCP smoke test and reviewable samples. Uses a new retained fixture, never the user's database. */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { makeRepo, makeRuntime, scratchDir } from '../packages/server/test/helpers.ts';
import { createHttpServer } from '../packages/server/src/http.ts';
import { loadOrCreateToken } from '../packages/server/src/auth.ts';
import { DOCUMENT_ASSETS } from '../packages/server/src/documents/engine.ts';

const root = resolve(import.meta.dirname, '..');
const output = resolve(process.argv[2] ?? '/private/tmp/orqestria-pdf-studio-samples');
await mkdir(output, { recursive: true });
const fixture = scratchDir(); const rt = makeRuntime(fixture);
const repo = await makeRepo(fixture);
const project = await rt.projects.register({ repoPath: repo, name: 'PDF Studio — ellenőrzés' }, 'smoke');
const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'PDF Studio mintakiadványok' }, 'smoke');
const token = loadOrCreateToken(rt.config.tokenPath);
const server = createHttpServer(rt, { token, uiDir: join(root, 'packages/ui/dist') });
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const run = rt.documents.mint({ projectId: project.id, cwd: repo, owner: { type: 'work_item', workItemId: item.id }, agentId: 'smoke', agentName: 'PDF Studio smoke', mode: 'read_only', readOnly: false });
let next = 0;
async function call(args: object) {
  const response = await fetch(`${url}/api/mcp/documents`, { method: 'POST', headers: { Authorization: `Bearer ${run.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++next, method: 'tools/call', params: { name: 'document_studio', arguments: args } }) });
  const reply = await response.json() as any;
  if (!response.ok || reply.error || reply.result?.isError) throw new Error(JSON.stringify(reply));
  return reply.result;
}
try {
  const hero = await rt.attachments.upload(project.id, { name: 'hero.png', mime: 'image/png', bytes: await readFile(join(root, 'docs/examples/pdf-studio/hero.png')), forWorkItem: true }, 'smoke');
  rt.attachments.attachToWorkItem(item.id, [hero.id], 'smoke');
  const asset = (await call({ action: 'asset', name: 'hero.png', attachmentId: hero.id })).structuredContent;
  const poster = process.argv.includes('--poster');
  const posterHelp = poster ? (await call({ action: 'help', topic: 'posters' })).structuredContent : undefined;
  for (const name of poster ? ['poster-riport'] : ['prospektus', 'riport', 'kutatas', 'infografika']) {
    const source = poster ? posterHelp.examples['poster-report.typ'] : name === 'prospektus' ? await readFile(join(root, 'docs/examples/pdf-studio/prospektus.typ'), 'utf8')
      : await readFile(join(DOCUMENT_ASSETS, 'examples', `${({ riport: 'report', kutatas: 'research', infografika: 'charts' } as Record<string, string>)[name]}.typ`), 'utf8');
    const sources = { 'main.typ': source, ...(name === 'prospektus' ? { 'brand.json': await readFile(join(root, 'docs/examples/pdf-studio/brand.json'), 'utf8') } : {}) };
    const doc = (await call({ action: 'render', title: name, sources, ...(poster ? { assets: { 'images/hero.png': asset.assetId } } : name === 'prospektus' ? { assets: { 'hero.png': asset.assetId } } : {}) })).structuredContent;
    for (let first = 1; first <= doc.pageCount; first += 4) {
      const pages = Array.from({ length: Math.min(4, doc.pageCount - first + 1) }, (_, index) => first + index);
      const inspected = await call({ action: 'inspect', documentId: doc.documentId, revision: doc.revision, pages });
      const images = inspected.content.filter((block: any) => block.type === 'image');
      for (let i = 0; i < images.length; i++) await writeFile(join(output, `${name}-${pages[i]}.png`), Buffer.from(images[i].data, 'base64'));
    }
    // A smoke script cannot perform a human/vision review. Retain an honest draft until the pages are inspected.
    const delivered = (await call({ action: 'deliver', documentId: doc.documentId, revision: doc.revision, stage: 'draft' })).structuredContent;
    for (const [key, ext] of [['pdf', 'pdf'], ['source', 'zip']]) await writeFile(join(output, `${name}.${ext}`), (await rt.attachments.content(delivered[key!].id)).bytes);
    await writeFile(join(output, `${name}.json`), JSON.stringify(doc, null, 2));
    console.log(JSON.stringify({ name, pages: doc.pageCount, checks: doc.checks, path: join(output, `${name}.pdf`) }));
  }
  if (process.argv.includes('--serve')) {
    await writeFile(join(output, 'browser.json'), JSON.stringify({ url: `${url}/app/#integrations`, projectId: project.id, fixture }));
    console.log(`Review UI: ${url}/app/#integrations`);
    await new Promise<void>(resolve => process.once('SIGTERM', resolve));
  }
} finally { run.release(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); rt.close(); }
