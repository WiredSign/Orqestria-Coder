/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted field by field */
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadOrCreateToken } from '../src/auth.ts';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { createHttpServer } from '../src/http.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });
const writer: ScriptFn = async (req) => {
  if (req.role === 'reviewer') return { answer: APPROVE };
  if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, `${req.phase}.txt`), `${req.phase}\n`);
  return { answer: `${req.phase} done` };
};

async function setup() {
  dir = scratchDir();
  const rt = makeRuntime(dir, {}, { backend: new ScriptedBackend({ script: writer }) });
  runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
  const other = await rt.projects.register({ repoPath: await makeRepo(dir, 'other') }, 'test');
  const [leo] = (['Leo', 'Maya', 'Nova'] as const).map((name, i) => rt.agents.create({ name, role: i === 0 ? 'Lead developer' : 'Reviewer', provider: (['claude-code', 'codex', 'antigravity'] as const)[i]! }, 'test'));
  // The small workflow with its former documentation step, which writes the implementation note.
  const small = rt.workflows.get('small');
  rt.workflows.save('small', { ...small, steps: [{ type: 'implementation', tdd: true }, { type: 'testing' }, { type: 'documentation' }] }, small.version, 'test');
  const token = loadOrCreateToken(rt.config.tokenPath);
  const server = createHttpServer(rt, { token });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = async (path: string) => (await fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${token}` } })).json() as Promise<any>;
  return { rt, project, other, leo: leo!, get };
}

function conversation(rt: Runtime, projectId: string, title: string): string {
  const id = randomUUID();
  const at = new Date().toISOString();
  rt.db.prepare('INSERT INTO chat_conversations (id, project_id, agent_id, title, created_by, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, ?, ?)').run(id, projectId, title, 'gabor', at, at);
  return id;
}

describe('Knowledge Base revision links', () => {
  it('names the task, its chat and the lead agent a revision\'s provenance points at, within the document\'s project only', async () => {
    const { rt, project, other, leo, get } = await setup();
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Cache the build status' }, 'gabor');
    const chat = conversation(rt, project.id, 'Status planning');
    rt.db.prepare('UPDATE work_items SET chat_conversation_id = ? WHERE id = ?').run(chat, item.id);
    await rt.orchestrator.start(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    const note = rt.knowledge.list(project.id).find((d) => d.canonicalKey === `impl-note:${item.id}`)!;

    const detail = await get(`/api/knowledge/${note.id}`);
    expect(detail.revisions[0].provenance).toMatchObject({ workItemId: item.id, leadAgentId: leo.id });
    expect(detail.revisions[0].links).toEqual({
      workItem: { id: item.id, title: 'Cache the build status' },
      chat: { conversationId: chat, title: 'Status planning' },
      leadAgent: { id: leo.id, name: 'Leo', avatarUrl: leo.avatarUrl, provider: 'claude-code' },
    });

    // A revision whose provenance names a work item of another project, a chat elsewhere and an
    // agent that never led an attempt in the project resolves to nothing.
    const stranger = rt.workItems.create({ projectId: other.id, type: 'subtask', title: 'Elsewhere' }, 'gabor');
    rt.db.prepare('UPDATE work_items SET chat_conversation_id = ? WHERE id = ?').run(conversation(rt, other.id, 'Other planning'), stranger.id);
    const maya = rt.agents.list().find((agent) => agent.name === 'Maya')!;
    const foreign = rt.knowledge.writeRevision({
      projectId: project.id, canonicalKey: 'architecture:project', docType: 'architecture', title: 'Architecture', content: 'Layers',
      provenance: { workItemId: stranger.id, leadAgentId: maya.id }, actor: 'test',
    }).document;
    expect((await get(`/api/knowledge/${foreign.id}`)).revisions[0].links).toEqual({ workItem: null, chat: null, leadAgent: null });
    // A person's edit names none of them.
    const edited = rt.knowledge.humanEdit(note.id, { content: 'Edited by hand', expectedVersion: note.currentVersion }, 'gabor');
    expect(edited.revision).not.toBeNull();
    const after = await get(`/api/knowledge/${note.id}`);
    expect(after.revisions.map((r: any) => r.links.workItem?.id ?? null)).toEqual([null, ...after.revisions.slice(1).map(() => item.id)]);
  });

  it('finds the lead agent of a revision written before the provenance named it through its attempt', async () => {
    const { rt, project, leo, get } = await setup();
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Older work' }, 'gabor');
    await rt.orchestrator.start(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    const attempt = rt.db.prepare(`
      SELECT pa.id FROM phase_attempts pa JOIN runs r ON r.id = pa.run_id WHERE r.work_item_id = ? AND pa.lead_agent_id = ? LIMIT 1
    `).get(item.id, leo.id) as { id: string };
    const older = rt.knowledge.writeRevision({
      projectId: project.id, canonicalKey: 'architecture:older', docType: 'architecture', title: 'Older', content: 'Written then',
      provenance: { workItemId: item.id, attemptId: attempt.id, leadAgentId: null }, actor: 'test',
    }).document;
    expect((await get(`/api/knowledge/${older.id}`)).revisions[0].links).toMatchObject({ workItem: { id: item.id }, chat: null, leadAgent: { id: leo.id, name: 'Leo' } });
  });
});
