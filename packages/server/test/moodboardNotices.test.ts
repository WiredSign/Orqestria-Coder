import { afterEach, describe, expect, it } from 'vitest';
import { NoticeService, type Notice } from '../src/notices.ts';
import type { MacNotifier } from '../src/macNotifier.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRepo, makeRoadmapRuntime, scratchDir } from './helpers.ts';

let rt: Runtime;
afterEach(async () => { rt?.moodboardAi.stop(); await rt?.moodboardAi.idle(); rt?.close(); });

async function setup(enabled = true) {
  const dir = scratchDir();
  rt = makeRoadmapRuntime(dir);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
  rt.settings.update({ 'notices.mac': enabled }, 'test');
  const sent: Array<{ title: string; subtitle?: string; body: string }> = [];
  const mac: MacNotifier = {
    post: async value => { sent.push(value); return 'shell'; },
    allow: async () => 'shell', openSettings: async () => undefined,
  };
  const notices = new NoticeService({ db: rt.db, events: rt.events, settings: rt.settings, mac });
  const notice: Notice = { type: 'moodboard', what: 'completed', kind: 'search', count: 2, requestedCount: 6, title: 'Shop',
    subject: { kind: 'moodboard', projectId: project.id, jobId: 'job-1', title: 'Shop' } };
  return { notices, notice, sent };
}

describe('moodboard notifications', () => {
  it('posts a durable toast notice and an honest native completion with the verified count', async () => {
    const { notices, notice, sent } = await setup();
    notices.notify(notice);
    expect(rt.events.readAfter().filter(event => event.type === 'notice.posted').map(event => event.payload.notice)).toEqual([notice]);
    expect(sent).toEqual([{ title: 'Design inspiration ready', body: 'Shop: 2 of 6 requested design images added. Only images we could verify were kept.' }]);
  });
  it('respects disabled system notifications while keeping the in-app event', async () => {
    const { notices, notice, sent } = await setup(false);
    notices.notify(notice);
    expect(rt.events.readAfter().filter(event => event.type === 'notice.posted')).toHaveLength(1);
    expect(sent).toEqual([]);
  });
  it('keeps completion, failure and changed inputs outside provider waiting suppression', async () => {
    const { notices, notice, sent } = await setup();
    notices.notify({ ...notice, kind: 'distill' });
    notices.notify({ ...notice, what: 'failed', subject: { ...notice.subject, jobId: 'job-2' } });
    notices.notify({ ...notice, what: 'stale', subject: { ...notice.subject, jobId: 'job-3' } });
    expect(sent).toEqual([
      { title: 'Style summary ready', body: 'Shop: your style summary is ready to review.' },
      { title: 'Design task needs attention', body: 'Shop: the design search could not finish.' },
      { title: 'Design selection changed', body: 'Shop: the design inputs changed. Review the selection before trying again.' },
    ]);
  });
  it('deduplicates the same terminal job after a notice service restart', async () => {
    const { notices, notice, sent } = await setup();
    notices.notify(notice);
    notices.notify(notice);
    const restarted = new NoticeService({ db: rt.db, events: rt.events, settings: rt.settings, mac: {
      post: async value => { sent.push(value); return 'shell'; }, allow: async () => 'shell', openSettings: async () => undefined,
    } });
    restarted.notify(notice);
    expect(rt.events.matching(notice.subject.projectId, 'notice.posted', 'moodboardJobId', 'job-1')).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });
  it('uses the saved notification language', async () => {
    const { notices, notice, sent } = await setup();
    notices.rememberLocale('hu');
    notices.notify(notice);
    expect(sent[0]!.title).toBe('Elkészültek a designinspirációk');
    expect(sent[0]!.body).toContain('2 / 6');
  });
});
