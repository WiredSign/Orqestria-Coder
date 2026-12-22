/**
 * The notification center (the bell in the header): every notice the runtime posts is kept, unread,
 * under its notice.posted event's id, listed newest first a page at a time, and marked read one by
 * one or all at once. Notices posted before the inbox existed arrive already read.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { migrate, openDatabase } from '../src/db.ts';
import { createHttpServer } from '../src/http.ts';
import { migrations } from '../src/migrations.ts';
import type { Notice, NoticeSubject } from '../src/notices.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];

afterEach(async () => {
  for (const rt of runtimes.splice(0)) {
    await rt.chat.idle();
    rt.close();
  }
  if (dir) cleanup(dir);
  dir = undefined;
});

async function setup() {
  dir = scratchDir();
  const rt = makeRuntime(dir);
  runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
  const subject = (n: number): Extract<NoticeSubject, { kind: 'run' }> => ({ kind: 'run', projectId: project.id, runId: `r${n}`, workItemId: `w${n}`, title: `Task ${n}` });
  const stuck = (n: number): Notice => ({ type: 'needs_you', what: 'stuck', agent: 'Leo', title: `Task ${n}`, subject: subject(n) });
  return { rt, projectId: project.id, stuck };
}

const noticeEvents = (rt: Runtime) => rt.events.readAfter({ after: 0, limit: 10_000 }).filter((e) => e.type === 'notice.posted');

describe('the notice inbox', () => {
  it('keeps every posted notice unread under its event id, newest first, a page at a time', async () => {
    const { rt, projectId, stuck } = await setup();
    rt.notices.notify(stuck(1));
    rt.notices.notify(stuck(2));
    rt.notices.notify(stuck(3));
    const ids = noticeEvents(rt).map((e) => e.id);
    expect(ids).toHaveLength(3);

    const first = rt.notices.inbox.page({ limit: 2 });
    expect(first.notices.map((n) => n.id)).toEqual([ids[2], ids[1]]);
    expect(first.notices[0]).toMatchObject({ projectId, notice: stuck(3), readAt: null });
    expect(first.unread).toBe(3);
    expect(first.next).toBe(ids[1]);

    const second = rt.notices.inbox.page({ limit: 2, before: first.next! });
    expect(second.notices.map((n) => n.id)).toEqual([ids[0]]);
    expect(second.next).toBeNull();
  });

  it('marks one notice read, and all of them up to the newest the person saw', async () => {
    const { rt, stuck } = await setup();
    rt.notices.notify(stuck(1));
    rt.notices.notify(stuck(2));
    const [one, two] = noticeEvents(rt).map((e) => e.id) as [number, number];

    expect(rt.notices.inbox.markRead(one)).toBe(true);
    expect(rt.notices.inbox.markRead(one)).toBe(false);
    expect(rt.notices.inbox.page({}).unread).toBe(1);

    // A notice that arrived after the list was shown stays unread.
    rt.notices.notify(stuck(3));
    expect(rt.notices.inbox.markAllRead(two)).toBe(1);
    const page = rt.notices.inbox.page({});
    expect(page.unread).toBe(1);
    expect(page.notices.map((n) => n.readAt === null)).toEqual([true, false, false]);
    expect(rt.notices.inbox.markAllRead()).toBe(1);
    expect(rt.notices.inbox.page({}).unread).toBe(0);
  });

  it('keeps a notice the dedupe holds back out of the inbox too', async () => {
    const { rt, projectId } = await setup();
    const security: Notice = { type: 'security', advisoryId: 'CVE-1', packageName: 'pkg', subject: { kind: 'security', projectId, findingId: 'f1', title: 'Portal' } };
    rt.notices.notify(security);
    rt.notices.notify(security);
    expect(rt.notices.inbox.page({}).notices).toHaveLength(1);
  });
});

describe('the notices migration', () => {
  it('brings the notices posted before it into the inbox as read', () => {
    const db = openDatabase(':memory:', { migrations: migrations.filter((m) => m.id !== '0074_notices' && m.id !== '0090_notices_without_project') });
    db.prepare("INSERT INTO projects (id, name, repo_path, default_branch, created_at, updated_at) VALUES ('p1', 'Portal', '/tmp/portal', 'main', 'then', 'then')").run();
    const notice = { type: 'resumed', agent: 'Leo', subject: { kind: 'chat', projectId: 'p1', conversationId: 'c1', messageId: 'm1' } };
    const event = db.prepare("INSERT INTO events (project_id, project_seq, type, payload, payload_hash, actor, created_at) VALUES ('p1', 1, 'notice.posted', ?, 'h', 'system', '2026-11-01T10:00:00.000Z') RETURNING id")
      .get(JSON.stringify({ notice })) as { id: number };
    db.prepare("INSERT INTO events (project_id, project_seq, type, payload, payload_hash, actor, created_at) VALUES ('p1', 2, 'work_item.created', '{}', 'h2', 'system', 'then')").run();

    // The later rebuild that lets a notice have no project runs after it and keeps the row (cliUpdateWiring.test.ts).
    expect(migrate(db)).toEqual(['0074_notices', '0090_notices_without_project']);
    const rows = db.prepare('SELECT id, project_id, notice, created_at, read_at FROM notices').all() as Array<Record<string, unknown>>;
    expect(rows).toEqual([{ id: event.id, project_id: 'p1', notice: JSON.stringify(notice), created_at: '2026-11-01T10:00:00.000Z', read_at: '2026-11-01T10:00:00.000Z' }]);
  });
});

describe('notice inbox routes', () => {
  it('lists the notices with the unread count, and marks one or all read', async () => {
    const { rt, stuck } = await setup();
    rt.notices.notify(stuck(1));
    rt.notices.notify(stuck(2));
    rt.notices.notify(stuck(3));
    const ids = noticeEvents(rt).map((e) => e.id);
    const server = createHttpServer(rt, { token: 'tok' });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method, headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, body: await res.json() as Record<string, unknown> };
    };
    try {
      const first = await call('GET', '/api/notices?limit=2');
      expect(first.status).toBe(200);
      expect((first.body.notices as Array<{ id: number }>).map((n) => n.id)).toEqual([ids[2], ids[1]]);
      expect(first.body).toMatchObject({ unread: 3, next: ids[1] });
      const second = await call('GET', `/api/notices?limit=2&before=${ids[1]}`);
      expect((second.body.notices as Array<{ id: number }>).map((n) => n.id)).toEqual([ids[0]]);
      expect(second.body.next).toBeNull();

      expect(await call('POST', `/api/notices/${ids[0]}/read`, {})).toEqual({ status: 200, body: { read: true, unread: 2 } });
      expect((await call('POST', '/api/notices/abc/read', {})).status).toBe(400);
      expect(await call('POST', '/api/notices/read-all', { through: ids[1] })).toEqual({ status: 200, body: { marked: 1, unread: 1 } });
      expect(await call('POST', '/api/notices/read-all', {})).toEqual({ status: 200, body: { marked: 1, unread: 0 } });
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
