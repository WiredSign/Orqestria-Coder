import { writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ScriptedBackend } from '../src/execution/backend.ts';
import { createHttpServer } from '../src/http.ts';
import { loadOrCreateToken } from '../src/auth.ts';
import { TryoutService } from '../src/tryout.ts';
import type { Runtime } from '../src/runtime.ts';
import type { CheckDef } from '../src/roadmap/types.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const runtimes: Runtime[] = [], servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  for (const rt of runtimes.splice(0)) { rt.chat.stop(); rt.orchestrator.stop(); await rt.chat.idle(); await rt.orchestrator.waitForIdle(); rt.close(); }
  vi.restoreAllMocks();
});

it.each(['pending_read', 'failed_test'] as const)('preserves the normal verification boundary: %s', async mode => {
  const dir = scratchDir();
  let check!: CheckDef;
  const backend = new ScriptedBackend({ script: request => {
    if (request.role === 'reviewer') return { answer: JSON.stringify({ verdict: 'approved', summary: 'Reviewed', findings: [] }) };
    if (request.mode === 'workspace_write') writeFileSync(join(request.cwd, 'report.txt'), 'approved total = 20\n');
    return { answer: 'Saved report.\n```orqestria-checks\n' + JSON.stringify([check]) + '\n```' };
  } });
  const rt = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend }); runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), settings: { autoPullBacklog: false,
    ...(mode === 'failed_test' ? { testCommand: [process.execPath, '-e', 'if (require("fs").existsSync("report.txt")) { console.error("ASSERTION: expected 20, got 19"); process.exit(1) }'] } : {}) } }, 'test');
  rt.agents.create({ name: 'Author', role: 'Developer', provider: 'claude-code' }, 'test');
  rt.agents.create({ name: 'Reviewer', role: 'Reviewer', provider: 'codex' }, 'test');
  const part = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Read report', committed: true }, 'test');
  const criterion = rt.roadmap.addCriterion(project.id, part.id, 'The saved total can be read', 'test');
  check = { criterionId: criterion.id, kind: 'api', requests: [{ method: 'GET', path: '/report', expectStatus: 200 }] };
  vi.spyOn(TryoutService.prototype, 'planFor').mockReturnValue({ via: 'launch', paths: [], mobile: false });
  let available = false;
  const preview = vi.spyOn(TryoutService.prototype, 'run').mockImplementation(async () => ({ report: available ? 'Read total = 20' : 'Read endpoint unavailable', shots: [], url: 'http://localhost:1234', verdict: { kind: 'shown' },
    checks: [{ def: check, outcome: { result: available ? 'passed' : 'not_run', log: [], failedStep: null, reason: available ? null : 'Fixture endpoint not started', pictures: [] } }] }));
  const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Read the report', runPolicy: { reviewRounds: 1 } }, 'test');
  rt.roadmap.link(project.id, part.id, item.id, 'test');
  const token = loadOrCreateToken(rt.config.tokenPath);
  const server = createHttpServer(rt, { token }); servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const post = (action: string) => fetch(`${base}/api/work-items/${item.id}/${action}`, { method: 'POST', headers, body: '{}' });
  expect((await post('start')).status).toBe(201);
  await rt.orchestrator.waitForIdle();
  const blocked = rt.orchestrator.latestRun(item.id)!;
  expect(blocked.state).toBe('blocked');
  expect(blocked.blockedDetail?.code).not.toBe('verification_replay_blocked');
  if (mode === 'failed_test') {
    expect(blocked.blockedDetail?.code).toBe('tests_rounds');
    const reports = rt.orchestrator.attempts(blocked.id).filter(a => a.phase === 'testing');
    expect(reports.length).toBeGreaterThan(0);
    expect(reports.every(a => a.artifactId && rt.orchestrator.artifact(a.artifactId).content.includes('ASSERTION: expected 20, got 19'))).toBe(true);
    expect(rt.events.matching(project.id, 'tests.finished', 'workItemId', item.id).every(e => e.payload.result === 'failed')).toBe(true);
    expect(preview).not.toHaveBeenCalled();
    return;
  }
  expect(blocked.blockedDetail?.code).toBe('verification_failed');
  const authorCalls = backend.calls.filter(c => c.role === 'lead' && c.phase === 'implementation').length;
  const completed = rt.orchestrator.attempts(blocked.id).filter(a => a.state === 'complete');
  available = true;
  expect((await post('resume')).status).toBe(200);
  await rt.orchestrator.waitForIdle();
  expect(rt.orchestrator.getRun(blocked.id).state).toBe('completed');
  expect(backend.calls.filter(c => c.role === 'lead' && c.phase === 'implementation')).toHaveLength(authorCalls);
  for (const previous of completed) expect(rt.orchestrator.attempts(blocked.id).find(a => a.id === previous.id)).toEqual(previous);
  expect(rt.orchestrator.attempts(blocked.id).filter(a => a.phase === 'preview').at(-1)?.selection.roadmapCheckResults).toEqual([expect.objectContaining({ result: 'passed' })]);
});
