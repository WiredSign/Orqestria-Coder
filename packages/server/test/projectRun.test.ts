/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted field by field */
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadOrCreateToken } from '../src/auth.ts';
import { createHttpServer } from '../src/http.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string;
let rt: Runtime;
let projectId: string;
let lead: string;
const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
const committed = (title: string, value = true) => rt.roadmap.createItem({ projectId, parentId: null, title, committed: value }, 't');

beforeEach(async () => {
  dir = scratchDir();
  rt = makeRuntime(dir);
  projectId = (await rt.projects.register({ repoPath: await makeRepo(dir) }, 't')).id;
  lead = rt.agents.create({ name: 'Orion', role: 'Architect', provider: 'codex' }, 't').id;
  rt.projectLead.update(projectId, { agentId: lead, autonomy: 'autonomous', instructions: '', expectedRevision: 0 }, 'person');
});
afterEach(() => { rt.close(); cleanup(dir); });

describe('a project run', () => {
  it('freezes the committed Roadmap items as the scope', () => {
    const a = committed('Login'), b = committed('Documents');
    committed('Exports', false);
    const run = rt.projectRun.start(projectId, { budget: 100, deadline: inHours(8) }, 'person');
    expect(run).toMatchObject({ status: 'active', initialCommitted: 2, budget: 100, spent: 0 });
    expect(run.scopeItemIds.sort()).toEqual([a.id, b.id].sort());
    committed('Later');
    expect(rt.projectRun.get(projectId)!.scopeItemIds).toHaveLength(2);
  });

  it('refuses a second active run of the same project', () => {
    committed('Login');
    const first = rt.projectRun.start(projectId, { budget: 100, deadline: inHours(8) }, 'person');
    expect(() => rt.projectRun.start(projectId, { budget: 50, deadline: inHours(4) }, 'person')).toThrow(expect.objectContaining({ code: 'conflict' }));
    expect(rt.projectRun.get(projectId)).toEqual(first);
  });

  it('refuses without an available project lead, and at the approval level', () => {
    committed('Login');
    rt.projectLead.update(projectId, { agentId: lead, autonomy: 'approval', instructions: '', expectedRevision: 1 }, 'person');
    expect(() => rt.projectRun.start(projectId, { budget: 100, deadline: inHours(8) }, 'person')).toThrow(expect.objectContaining({ code: 'conflict' }));
    rt.projectLead.update(projectId, { agentId: null, autonomy: 'autonomous', instructions: '', expectedRevision: 2 }, 'person');
    expect(() => rt.projectRun.start(projectId, { budget: 100, deadline: inHours(8) }, 'person')).toThrow(expect.objectContaining({ code: 'conflict' }));
  });

  it('refuses a deadline in the past or more than 48 hours away, and a budget below 1', () => {
    committed('Login');
    for (const input of [{ budget: 100, deadline: inHours(-1) }, { budget: 100, deadline: inHours(49) }, { budget: 0, deadline: inHours(8) }]) {
      expect(() => rt.projectRun.start(projectId, input, 'person')).toThrow(expect.objectContaining({ code: 'validation_error' }));
    }
    expect(rt.projectRun.get(projectId)).toBeNull();
  });

  it('stops at the budget, at the deadline and when the scope is done', () => {
    const item = committed('Login');
    rt.roadmap.addCriterion(projectId, item.id, 'A person can sign in', 't');
    rt.projectRun.start(projectId, { budget: 3, deadline: inHours(8) }, 'person');
    rt.db.prepare("UPDATE projects SET settings=json_set(settings,'$.projectRun.spent',2) WHERE id=?").run(projectId);
    expect(rt.projectRun.settle(projectId).status).toBe('active');
    rt.db.prepare("UPDATE projects SET settings=json_set(settings,'$.projectRun.spent',3) WHERE id=?").run(projectId);
    expect(rt.projectRun.settle(projectId)).toMatchObject({ status: 'stopped', stoppedReason: 'budget', spent: 3 });

    rt.db.prepare("UPDATE projects SET settings = json_remove(settings, '$.projectRun') WHERE id = ?").run(projectId);
    rt.projectRun.start(projectId, { budget: 10, deadline: inHours(1) }, 'person');
    rt.db.prepare("UPDATE projects SET settings = json_set(settings, '$.projectRun.deadline', ?) WHERE id = ?").run(inHours(-0.1), projectId);
    expect(rt.projectRun.get(projectId)).toMatchObject({ status: 'stopped', stoppedReason: 'deadline' });

    rt.db.prepare("UPDATE projects SET settings = json_remove(settings, '$.projectRun') WHERE id = ?").run(projectId);
    rt.projectRun.start(projectId, { budget: 10, deadline: inHours(8) }, 'person');
    rt.roadmapEvidence.confirm(projectId, item.id, rt.roadmap.plan(projectId).version, 'person');
    expect(rt.projectRun.progress(projectId)).toMatchObject({ total: 1, verified: 1, state: 'done' });
    expect(rt.projectRun.settle(projectId)).toMatchObject({ status: 'active' });
    rt.projectRun.noteSlice(projectId, 'ideate', 1);
    expect(rt.projectRun.settle(projectId)).toMatchObject({ status: 'done', stoppedReason: 'done', ideateDone: true, ideateSpent: 1 });
  });

  it('refuses a limit for a service not marked as paid', () => {
    committed('Login');
    expect(() => rt.projectRun.start(projectId, { budget: 10, deadline: inHours(8), paidCaps: { 'media-studio': 5 } }, 'person')).toThrow(expect.objectContaining({ code: 'validation_error' }));
    expect(rt.projectRun.get(projectId)).toBeNull();
  });

  it('refuses to start without a committed Roadmap part', () => {
    committed('Idea only', false);
    expect(() => rt.projectRun.start(projectId, { budget: 10, deadline: inHours(8) }, 'person')).toThrow(expect.objectContaining({ code: 'conflict' }));
  });

  it('keeps the run when the project settings are saved from an older copy', () => {
    committed('Login');
    const stale = rt.projects.get(projectId).settings;
    rt.projectRun.start(projectId, { budget: 10, deadline: inHours(8) }, 'person');
    rt.db.prepare("UPDATE projects SET settings=json_set(settings,'$.projectRun.spent',4) WHERE id=?").run(projectId);
    rt.projects.update(projectId, { settings: { ...stale, maxExecutionsPerRun: 30 } }, 'person');
    expect(rt.projectRun.get(projectId)).toMatchObject({ status: 'active', spent: 4 });
    rt.projects.update(projectId, { settings: { maxExecutionsPerRun: 31 } }, 'person');
    expect(rt.projectRun.get(projectId)).toMatchObject({ status: 'active', spent: 4 });
  });

  it('caps must-have additions at a fifth of the initial committed items', () => {
    for (let i = 0; i < 10; i++) committed(`Part ${i}`);
    rt.projectRun.start(projectId, { budget: 100, deadline: inHours(8) }, 'person');
    const extra = [committed('Must 1'), committed('Must 2'), committed('Must 3')];
    expect(extra.map((item) => rt.projectRun.addMust(projectId, item.id, 'Orion'))).toEqual([true, true, false]);
    expect(rt.projectRun.get(projectId)!.scopeItemIds).toHaveLength(12);
  });

  it('counts owner-only criteria apart', () => {
    const item = committed('Login');
    const own = rt.roadmap.addCriterion(projectId, item.id, 'The page loads', 't');
    const real = rt.roadmap.addCriterion(projectId, item.id, 'A real Ügyfélkapu account signs in', 't');
    rt.projectRun.start(projectId, { budget: 10, deadline: inHours(8) }, 'person');
    rt.projectRun.markOwnerOnly(projectId, real.id, 'Orion');
    expect(rt.projectRun.progress(projectId)).toMatchObject({ total: 1, ownerOnly: { total: 1, confirmed: 0 } });
    expect(own.id).not.toBe(real.id);
  });

  describe('over HTTP', () => {
    let server: Server;
    let base: string;
    let token: string;
    beforeEach(async () => {
      token = loadOrCreateToken(rt.config.tokenPath);
      server = createHttpServer(rt, { token, allowedOrigins: ['http://localhost:5178'] });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterEach(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${base}${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: res.status, body: await res.json() as any };
    };

    it('starts, reads and stops a run', async () => {
      committed('Login');
      expect((await call('GET', `/api/projects/${projectId}/run`)).body).toEqual({ run: null, progress: null });
      const started = await call('POST', `/api/projects/${projectId}/run`, { budget: 20, deadline: inHours(8), paidServers: ['media-studio'], paidCaps: { 'media-studio': 5 } });
      expect(started.status).toBe(200);
      expect(started.body).toMatchObject({ status: 'active', paidCaps: { 'media-studio': 5 } });
      expect((await call('GET', `/api/projects/${projectId}/run`)).body).toMatchObject({ run: { status: 'active' }, progress: { total: 0, state: 'open' } });
      expect((await call('DELETE', `/api/projects/${projectId}/run`)).body).toMatchObject({ status: 'stopped', stoppedReason: 'person' });
    });
  });
});
