import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBackend } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRepo, makeRoadmapRuntime, scratchDir } from './helpers.ts';

let rt: Runtime;
afterEach(async () => { rt?.moodboardAi.stop(); await rt?.moodboardAi.idle(); rt?.close(); });

describe('moodboard completion in the running runtime', () => {
  it('posts one durable Roadmap notice and does not replay it during recovery', async () => {
    const dir = scratchDir();
    const backend = new ScriptedBackend({ script: () => ({ answer: '# Design\nUse clear hierarchy.' }) });
    rt = makeRoadmapRuntime(dir, {}, { backend });
    const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
    rt.moodboard.addReference(project.id, { title: 'Selected interface', sourceUrl: 'https://example.com/shot', state: 'liked', requestId: 'selected' }, 'user', { human: true });
    const job = rt.moodboardAi.start(project.id, { kind: 'distill', requestId: 'summary' }, 'user');
    await rt.moodboardAi.idle();
    const notices = () => rt.events.matching(project.id, 'notice.posted', 'moodboardJobId', job.id);
    expect(notices()).toHaveLength(1);
    expect(notices()[0]!.payload.notice).toMatchObject({ type: 'moodboard', kind: 'distill', what: 'completed', subject: { kind: 'moodboard', projectId: project.id, jobId: job.id } });
    rt.db.prepare("UPDATE moodboard_jobs SET status='running' WHERE id=?").run(job.id);
    await rt.moodboardAi.recover(); await rt.moodboardAi.idle();
    expect(notices()).toHaveLength(1);
    expect(backend.calls).toHaveLength(1);
  });
});
