import { afterEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createHttpServer } from '../src/http.ts';
import { loadOrCreateToken } from '../src/auth.ts';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DOCUMENT_ASSETS } from '../src/documents/engine.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const open: Array<{ rt: Runtime; server: Server }> = [];
afterEach(async () => { for (const { rt, server } of open.splice(0)) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); rt.close(); } });
async function setup() {
  const dir = scratchDir(); const rt = makeRuntime(dir); const repo = await makeRepo(dir);
  const project = await rt.projects.register({ repoPath: repo, name: 'PDF MCP' }, 'test');
  const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Report' }, 'test');
  const token = loadOrCreateToken(rt.config.tokenPath); const server = createHttpServer(rt, { token });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)); open.push({ rt, server });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const ctx = { projectId: project.id, cwd: repo, owner: { type: 'work_item' as const, workItemId: item.id }, agentId: 'agent-iris', agentName: 'Iris', mode: 'read_only' as const, readOnly: false };
  return { rt, repo, project, item, token, url, ctx };
}

describe('PDF Studio integration and scoped MCP', () => {
  it.each([
    ['editorial', 'design-principles.md'],
    ['prepress', 'production-and-critique.md'],
  ])('serves the %s reference through scoped MCP to authors and reviewers', async (topic, file) => {
    const f = await setup();
    for (const readOnly of [false, true]) {
      const run = f.rt.documents.mint({ ...f.ctx, readOnly });
      const call = async (args: object) => {
        const response = await fetch(`${f.url}/api/mcp/documents`, { method: 'POST', headers: { Authorization: `Bearer ${run.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'document_studio', arguments: args } }) });
        expect(response.status).toBe(200);
        const reply = await response.json() as any;
        expect(reply.result.isError).not.toBe(true);
        return reply.result.structuredContent;
      };
      // A caller follows the advertised reference request without knowing a host file path.
      const posters = await call({ action: 'help', topic: 'posters' });
      expect(posters.references?.[topic]).toEqual({ action: 'help', topic });
      const reference = await call(posters.references[topic]);
      expect(reference.reference.name).toBe(file);
      expect(reference.reference.content).toBe(await readFile(join(DOCUMENT_ASSETS, 'skills/document-poster-art/references', file!), 'utf8'));
      // Progressive disclosure: reference replies do not repeat the skill or large examples.
      expect(reference.skill).toBeUndefined();
      expect(reference.examples).toBeUndefined();
      run.release();
    }
  });
  it('loads the bundled poster skill and executable example through scoped MCP, including for reviewers', async () => {
    const f = await setup();
    for (const readOnly of [false, true]) {
      const run = f.rt.documents.mint({ ...f.ctx, readOnly });
      const response = await fetch(`${f.url}/api/mcp/documents`, { method: 'POST', headers: { Authorization: `Bearer ${run.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'document_studio', arguments: { action: 'help', topic: 'posters' } } }) });
      const reply = await response.json() as any;
      expect(response.status).toBe(200);
      expect(reply.result.isError).not.toBe(true);
      const help = reply.result.structuredContent;
      expect(help.skill.name).toBe('document-poster-art');
      expect(help.skill.content).toBe(await readFile(join(DOCUMENT_ASSETS, 'skills/document-poster-art/SKILL.md'), 'utf8'));
      expect(help.examples['poster-report.typ']).toBe(await readFile(join(DOCUMENT_ASSETS, 'examples/poster-report.typ'), 'utf8'));
      expect(help.exampleAssets).toEqual(['images/hero.png']);
      run.release();
    }
  });
  it('is enabled by default in Integrations and can be disabled through its authenticated route', async () => {
    const f = await setup();
    const response = await fetch(`${f.url}/api/integrations/documents`, { headers: { Authorization: `Bearer ${f.token}` } });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ enabled: true, state: 'ready' });
    const saved = await fetch(`${f.url}/api/integrations/documents`, { method: 'POST', headers: { Authorization: `Bearer ${f.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: false }) });
    expect(saved.status).toBe(200); expect(await saved.json()).toMatchObject({ enabled: false });
  });
  it('requires a live run token, lists one truthful tool, and never accepts the owner API token', async () => {
    const f = await setup(); const run = f.rt.documents.mint(f.ctx);
    const rpc = (token: string, method = 'tools/list', params?: object) => fetch(`${f.url}/api/mcp/documents`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    expect((await rpc(f.token)).status).toBe(401);
    const list = await (await rpc(run.token)).json() as any;
    expect(list.result.tools).toHaveLength(1);
    expect(list.result.tools[0]).toMatchObject({ name: 'document_studio', annotations: { readOnlyHint: false } });
    const help = await (await rpc(run.token, 'tools/call', { name: 'document_studio', arguments: { action: 'help' } })).json() as any;
    expect(help.result.isError).not.toBe(true); expect(help.result.structuredContent.fonts).toContain('Source Sans 3');
    run.release(); expect((await rpc(run.token)).status).toBe(401);
  });
  it('gives Claude, Codex and Antigravity private document access and revokes it with the run', async () => {
    const f = await setup(); const agent = f.rt.agents.create({ name: 'PDF Tester', role: 'Tester', provider: 'codex' }, 'test');
    for (const provider of ['claude-code', 'codex', 'antigravity'] as const) {
      const access = await f.rt.mcp.forRun(f.project.id, { ...agent, provider }, f.repo, { mode: 'read_only', owner: f.ctx.owner });
      expect(access.servers.some(s => s.name === 'orqestria_documents')).toBe(true);
      expect(access.run?.scopedExternalOperations).toBe(true);
      expect(access.servers.map(s => s.instruction).join(' ')).not.toMatch(/Bearer /);
      if (provider === 'claude-code') expect(access.run?.allow?.every(tool => tool.includes('/'))).toBe(true);
      if (provider === 'codex') {
        const token = access.run?.env?.ORQESTRIA_DOCUMENTS_TOKEN!;
        expect(f.rt.documents.contextFor(token)).not.toBeNull(); access.release?.(); expect(f.rt.documents.contextFor(token)).toBeNull();
      } else access.release?.();
    }
  });
});
