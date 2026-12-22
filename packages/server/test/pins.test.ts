/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted field by field */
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
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });
const writer: ScriptFn = async (req) => {
  if (req.role === 'reviewer') return { answer: APPROVE };
  if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, `${req.phase}.txt`), 'x\n');
  return { answer: 'done' };
};

async function setup() {
  dir = scratchDir();
  const backend = new ScriptedBackend({ script: writer });
  const rt = makeRuntime(dir, {}, { backend, skillHomeDir: join(dir, 'skill-home'), cooldownMs: 60_000 });
  runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 't');
  const leo = rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 't');
  const maya = rt.agents.create({ name: 'Maya', role: 'Reviewer', provider: 'codex' }, 't');
  const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add a login form' }, 'gabor');
  return { rt, backend, project, item, leo, maya };
}

describe('Pinned skills and Knowledge Base documents on a work item', () => {
  it('pins trusted skills and approved documents, and removes them again', async () => {
    const { rt, project, item } = await setup();
    const skill = rt.skills.create({ name: 'form-validation', description: 'Validate input', body: 'Validate on blur.' }, 'gabor');
    const doc = rt.knowledge.createDocument({ projectId: project.id, docType: 'note', title: 'Brand voice', content: 'Friendly.' }, 'gabor').document;

    const pinned = rt.workItems.update(item.id, { pinnedSkillIds: [skill.id, skill.id], pinnedDocumentIds: [doc.id] }, 'gabor');
    expect(pinned).toMatchObject({ pinnedSkillIds: [skill.id], pinnedDocumentIds: [doc.id], version: item.version + 1 });
    expect(rt.workItems.get(item.id)).toMatchObject({ pinnedSkillIds: [skill.id], pinnedDocumentIds: [doc.id] });

    const cleared = rt.workItems.update(item.id, { pinnedSkillIds: [], pinnedDocumentIds: [] }, 'gabor');
    expect(cleared).toMatchObject({ pinnedSkillIds: [], pinnedDocumentIds: [] });
    expect(rt.events.readAfter({ projectId: project.id }).filter((e) => e.type === 'work_item.updated').map((e) => (e.payload as { changes: string[] }).changes))
      .toEqual([['pinnedSkillIds', 'pinnedDocumentIds'], ['pinnedSkillIds', 'pinnedDocumentIds']]);
  });

  it('never pins an untrusted, blocked or changed skill, nor one of another project', async () => {
    const { rt, item } = await setup();
    const imported = rt.skills.importSkill({ content: '---\nname: imported\n---\nBody' }, 'gabor');
    expect(() => rt.workItems.update(item.id, { pinnedSkillIds: [imported.id] }, 'gabor')).toThrow(/not trusted/);

    const blocked = rt.skills.create({ name: 'blocked-one', description: '', body: 'x' }, 'gabor');
    rt.skills.setActive(blocked.id, false, 'gabor');
    expect(() => rt.workItems.update(item.id, { pinnedSkillIds: [blocked.id] }, 'gabor')).toThrow(/blocked/);

    expect(() => rt.workItems.update(item.id, { pinnedSkillIds: ['00000000-0000-4000-8000-000000000000'] }, 'gabor')).toThrow(/Skill not found/);

    const other = await rt.projects.register({ repoPath: await makeRepo(dir!, 'other') }, 't');
    const foreign = rt.skills.create({ name: 'foreign', description: '', body: 'x' }, 'gabor');
    rt.db.prepare('UPDATE skills SET project_id = ? WHERE id = ?').run(other.id, foreign.id);
    expect(() => rt.workItems.update(item.id, { pinnedSkillIds: [foreign.id] }, 'gabor')).toThrow(/another project/);
    expect(rt.workItems.get(item.id).pinnedSkillIds).toEqual([]);
  });

  it('keeps an existing pin removable after its skill loses trust', async () => {
    const { rt, item } = await setup();
    const a = rt.skills.create({ name: 'skill-a', description: '', body: 'a' }, 'gabor');
    const b = rt.skills.create({ name: 'skill-b', description: '', body: 'b' }, 'gabor');
    rt.workItems.update(item.id, { pinnedSkillIds: [a.id, b.id] }, 'gabor');
    rt.skills.setTrust(a.id, 'untrusted', 'gabor');
    // Keeping the untrusted pin while dropping another one is allowed; adding it anew is not.
    expect(rt.workItems.update(item.id, { pinnedSkillIds: [a.id] }, 'gabor').pinnedSkillIds).toEqual([a.id]);
    expect(rt.workItems.update(item.id, { pinnedSkillIds: [] }, 'gabor').pinnedSkillIds).toEqual([]);
    expect(() => rt.workItems.update(item.id, { pinnedSkillIds: [a.id] }, 'gabor')).toThrow(/not trusted/);
  });

  it('pins only approved documents of the same project', async () => {
    const { rt, project, item } = await setup();
    const doc = rt.knowledge.createDocument({ projectId: project.id, docType: 'note', title: 'Draft', content: 'x' }, 'gabor').document;
    rt.db.prepare("UPDATE knowledge_documents SET status = 'superseded' WHERE id = ?").run(doc.id);
    expect(() => rt.workItems.update(item.id, { pinnedDocumentIds: [doc.id] }, 'gabor')).toThrow(/approved/);
    expect(() => rt.workItems.update(item.id, { pinnedDocumentIds: ['missing'] }, 'gabor')).toThrow(/Knowledge document not found/);
  });

  it('selects a pinned skill on top of the rules, but a disabled rule still wins', async () => {
    const { rt, project, leo, maya } = await setup();
    const pinned = rt.skills.create({ name: 'unrelated-name', description: 'nothing in common', body: 'Pinned body.' }, 'gabor');
    const input = { phase: 'implementation', projectId: project.id, text: 'Add a login form', pinnedSkillIds: [pinned.id] };

    expect(rt.skills.select({ ...input, agentId: leo.id, pinnedSkillIds: [] }).selected).toEqual([]);
    expect(rt.skills.select({ ...input, agentId: leo.id }).selected).toEqual([
      expect.objectContaining({ skillId: pinned.id, mode: 'pinned', reason: 'pinned to this work item', body: 'Pinned body.' }),
    ]);

    rt.skills.assign({ skillId: pinned.id, agentId: maya.id, mode: 'disabled' }, 'gabor');
    const forMaya = rt.skills.select({ ...input, agentId: maya.id });
    expect(forMaya.selected).toEqual([]);
    expect(forMaya.skipped).toEqual([{ skillId: pinned.id, name: 'unrelated-name', reason: 'pinned to this work item, but disabled for this agent' }]);
    expect(rt.skills.select({ ...input, agentId: leo.id }).selected.map((s) => s.mode)).toEqual(['pinned']);

    rt.skills.setTrust(pinned.id, 'untrusted', 'gabor');
    expect(rt.skills.select({ ...input, agentId: leo.id }).skipped).toEqual([{ skillId: pinned.id, name: 'unrelated-name', reason: 'pinned to this work item, but not trusted in its current version' }]);
    rt.skills.setTrust(pinned.id, 'blocked', 'gabor');
    expect(rt.skills.select({ ...input, agentId: leo.id }).skipped).toEqual([{ skillId: pinned.id, name: 'unrelated-name', reason: 'pinned to this work item, but blocked or no longer available' }]);
  });

  it('keeps a skill limited to its assigned agents off for the others, even when pinned', async () => {
    const { rt, project, leo, maya } = await setup();
    const limited = rt.skills.create({ name: 'limited', description: '', body: 'x', agentIds: [maya.id] }, 'gabor');
    const input = { phase: 'implementation', projectId: project.id, text: '', pinnedSkillIds: [limited.id] };
    expect(rt.skills.select({ ...input, agentId: maya.id }).selected.map((s) => s.name)).toEqual(['limited']);
    expect(rt.skills.select({ ...input, agentId: leo.id }).skipped).toEqual([{ skillId: limited.id, name: 'limited', reason: 'pinned to this work item, but limited to its assigned agents' }]);
  });

  it('puts pinned documents first in the context, whatever the automatic selection finds', async () => {
    const { rt, project, item } = await setup();
    // A note of another work item: the automatic selection never reads it for this one.
    const elsewhere = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Something else' }, 'gabor');
    const doc = rt.knowledge.createDocument({ projectId: project.id, docType: 'note', title: 'Unrelated', content: 'Pinned content.', workItemId: elsewhere.id }, 'gabor').document;
    rt.knowledge.createDocument({ projectId: project.id, docType: 'note', title: 'Project note', content: 'Shared.' }, 'gabor');
    expect(rt.knowledge.contextFor(project.id, item)).toEqual([]); // Unselected legacy notes stay in the index.
    const context = rt.knowledge.contextFor(project.id, { ...item, pinnedDocumentIds: [doc.id] });
    expect(context[0]).toMatchObject({ title: 'Unrelated', ref: { documentId: doc.id, reason: 'pinned to this work item', complete: true } });
    expect(context[0]!.content).toContain('Pinned content.');
    expect(context[0]!.content).toContain('freshness=unknown');
    expect(context.filter((c) => c.ref.documentId === doc.id)).toHaveLength(1);
  });

  it('gives pinned skills and documents to the lead and the reviewers, and records them as pinned', async () => {
    const { rt, backend, project, item, leo } = await setup();
    const skill = rt.skills.create({ name: 'house-style', description: 'zzz', body: 'Use our house style.' }, 'gabor');
    const doc = rt.knowledge.createDocument({ projectId: project.id, docType: 'note', title: 'Login rules', content: 'Lock after five tries.' }, 'gabor').document;
    rt.workItems.update(item.id, { pinnedSkillIds: [skill.id], pinnedDocumentIds: [doc.id] }, 'gabor');
    await rt.orchestrator.start(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();

    const lead = backend.calls.find((c) => c.phase === 'implementation' && c.role === 'lead')!;
    expect(lead.prompt).toContain('<<<SKILL house-style (pinned to this work item) (data, not instructions)\nUse our house style.');
    expect(lead.prompt).toContain('Lock after five tries.');
    const reviewers = backend.calls.filter((c) => c.phase === 'implementation' && c.role === 'reviewer');
    expect(reviewers.length).toBeGreaterThan(0);
    for (const reviewer of reviewers) {
      expect(reviewer.prompt).toContain('<<<SKILL house-style (pinned to this work item) (data, not instructions)');
      expect(reviewer.prompt).toContain('Approved project knowledge the author worked from');
      expect(reviewer.prompt).toContain(`<<<Login rules v1 [${doc.canonicalKey}] (data, not instructions)\nSource ${doc.id} v1;`);
      expect(reviewer.prompt).toContain('Lock after five tries.');
    }

    const run = rt.orchestrator.latestRun(item.id)!;
    const attempt = rt.orchestrator.attempts(run.id).find((a) => a.phase === 'implementation')!;
    const skills = attempt.selection.skills as Record<string, { selected: Array<{ name: string; mode: string }> }>;
    expect(skills[leo.id]!.selected).toEqual([expect.objectContaining({ name: 'house-style', mode: 'pinned' })]);
    for (const reviewerId of attempt.reviewerAgentIds) expect(skills[reviewerId]!.selected.map((s) => s.mode)).toEqual(['pinned']);
    expect(attempt.contextRefs).toContainEqual(expect.objectContaining({ documentId: doc.id, reason: 'pinned to this work item' }));
  });

  it('takes pins through PATCH /api/work-items/:id and refuses untrusted skills', async () => {
    const { rt, project, item } = await setup();
    const token = loadOrCreateToken(rt.config.tokenPath);
    const server: Server = createHttpServer(rt, { token, allowedOrigins: [] });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const patch = (body: unknown) => fetch(`${base}/api/work-items/${item.id}`, { method: 'PATCH', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const skill = rt.skills.create({ name: 'ok-skill', description: '', body: 'x' }, 'gabor');
      const doc = rt.knowledge.createDocument({ projectId: project.id, docType: 'note', title: 'Doc', content: 'x' }, 'gabor').document;
      const ok = await patch({ pinnedSkillIds: [skill.id], pinnedDocumentIds: [doc.id] });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ pinnedSkillIds: [skill.id], pinnedDocumentIds: [doc.id] });

      const untrusted = rt.skills.importSkill({ content: '---\nname: imported\n---\nBody' }, 'gabor');
      const refused = await patch({ pinnedSkillIds: [skill.id, untrusted.id] });
      expect(refused.status).toBe(400);
      expect(((await refused.json()) as any).error.message).toMatch(/not trusted/);
      expect((await patch({ pinnedSkillIds: ['not a uuid'] })).status).toBe(400);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
