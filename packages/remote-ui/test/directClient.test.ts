import { describe, expect, it, vi } from 'vitest';
import { DirectOrqestriaClient } from '../src/directClient.ts';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function setup(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => handler(String(input), init ?? {}));
  const onUnauthorized = vi.fn();
  const client = new DirectOrqestriaClient({ token: () => 'tok', onUnauthorized, fetchImpl: fetchImpl as unknown as typeof fetch, locale: 'hu' });
  return { client, fetchImpl, onUnauthorized };
}

const call = (f: ReturnType<typeof setup>['fetchImpl'], i = 0) => ({ url: String(f.mock.calls[i]![0]), init: f.mock.calls[i]![1] as RequestInit });

describe('DirectOrqestriaClient paths', () => {
  it('uses the same /api paths as the relay client, with the bearer token', async () => {
    const { client, fetchImpl } = setup(() => json([]));
    await client.projects();
    await client.conversations('p 1');
    await client.conversation('c1');
    await client.approvals('p1');
    await client.approvals('p1', 'approved');
    await client.board('p1');
    await client.gitChanges('p1');
    await client.gitChangesDiff('p1', 'checkout', 'src/a b.ts');
    expect(fetchImpl.mock.calls.map((c) => String(c[0]))).toEqual([
      '/api/projects', '/api/projects/p%201/chat', '/api/chat/c1',
      '/api/projects/p1/approvals?state=pending', '/api/projects/p1/approvals?state=approved',
      '/api/projects/p1/board', '/api/projects/p1/git/changes',
      '/api/projects/p1/git/changes/diff?scope=checkout&path=src%2Fa%20b.ts',
    ]);
    const headers = new Headers(call(fetchImpl).init.headers);
    expect(headers.get('authorization')).toBe('Bearer tok');
    expect(headers.get('accept-language')).toBe('hu');
  });

  it('posts JSON bodies for chat, answers, unblock and approvals', async () => {
    const { client, fetchImpl } = setup(() => json({}));
    await client.sendChatMessage('p1', { conversationId: 'c1', message: 'hi' });
    await client.answerChatTask('t1', 'yes');
    await client.unblockChatTask('t1', { instruction: 'go' });
    await client.decideApproval('a1', 'request_changes', 'why');
    await client.decideApproval('a1', 'approve');
    const sent = fetchImpl.mock.calls.map((c) => [String(c[0]), (c[1] as RequestInit).method, JSON.parse(String((c[1] as RequestInit).body))]);
    expect(sent).toEqual([
      ['/api/projects/p1/chat', 'POST', { conversationId: 'c1', message: 'hi' }],
      ['/api/chat-tasks/t1/answer', 'POST', { answer: 'yes' }],
      ['/api/chat-tasks/t1/unblock', 'POST', { choice: { instruction: 'go' } }],
      ['/api/approvals/a1/decision', 'POST', { decision: 'request_changes', comment: 'why' }],
      ['/api/approvals/a1/decision', 'POST', { decision: 'approve' }],
    ]);
    expect(new Headers(call(fetchImpl).init.headers).get('content-type')).toBe('application/json');
  });
});

describe('DirectOrqestriaClient errors', () => {
  it('calls onUnauthorized on 401', async () => {
    const { client, onUnauthorized } = setup(() => json({ error: 'no' }, 401));
    await expect(client.projects()).rejects.toMatchObject({ code: 'unauthorized' });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it.each([502, 503, 504])('reports an unreachable computer on %i', async (status) => {
    const { client, onUnauthorized } = setup(() => json({ error: 'x' }, status));
    await expect(client.projects()).rejects.toMatchObject({ code: 'unreachable' });
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it('reports an unreachable computer when the fetch fails', async () => {
    const { client } = setup(() => { throw new TypeError('network'); });
    await expect(client.board('p1')).rejects.toMatchObject({ code: 'unreachable' });
  });

  it('reads both error shapes', async () => {
    const a = setup(() => json({ error: { code: 'bad', message: 'Bad thing' } }, 400));
    await expect(a.client.projects()).rejects.toMatchObject({ code: 'bad', message: 'Bad thing' });
    const b = setup(() => json({ error: 'Plain text' }, 400));
    await expect(b.client.projects()).rejects.toMatchObject({ code: 'http_400', message: 'Plain text' });
  });
});

describe('DirectOrqestriaClient apps', () => {
  it('lists the running apps and opens one', async () => {
    const apps = [{ id: 'a1', projectId: 'p1', projectName: 'Shop', workItemId: 'w1', state: 'running', label: 'Shop preview' }];
    const { client, fetchImpl } = setup((url) => (url === '/remote/apps' ? json({ apps }) : json({ url: 'https://x.remote.apps.orqestria.com/?t=1' })));
    expect(await client.apps()).toEqual(apps);
    expect(await client.openApp('a1')).toBe('https://x.remote.apps.orqestria.com/?t=1');
    const open = call(fetchImpl, 1);
    expect(open.url).toBe('/remote/apps/open');
    expect(open.init.method).toBe('POST');
    expect(JSON.parse(String(open.init.body))).toEqual({ id: 'a1' });
    expect(new Headers(open.init.headers).get('authorization')).toBe('Bearer tok');
  });
});

describe('DirectOrqestriaClient browser view', () => {
  it('reads the live browsers and a picture of one', async () => {
    const sessions = [{ id: 's/1', agentName: 'Mira', title: 'Check' }];
    const { client, fetchImpl } = setup((url) => (url === '/api/browser/sessions' ? json(sessions) : json({ image: 'AAAA' })));
    expect(await client.browserSessions()).toEqual(sessions);
    expect(await client.browserPreview('s/1')).toEqual({ image: 'AAAA' });
    expect(call(fetchImpl, 1).url).toBe('/api/browser/sessions/s%2F1/preview');
    expect(call(fetchImpl, 1).init.method).toBe('GET');
  });
});

describe('DirectOrqestriaClient events', () => {
  const stream = (chunks: string[]) => new Response(new ReadableStream<Uint8Array>({
    start(c) { for (const chunk of chunks) c.enqueue(new TextEncoder().encode(chunk)); c.close(); },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });

  it('parses SSE blocks across chunks, resumes with last-event-id and closes at the end', async () => {
    const { client, fetchImpl } = setup(() => stream([': ping\n\nid: 5\ndata: {"a"', ':1}\n\nid: 6\r\ndata: {"b":2}\r\n\r\nid: 7\ndata: not json\n\n']));
    const events: Array<[number, unknown]> = [];
    const closed = new Promise<void>((resolve) => {
      client.subscribeProjectEvents('p 1', 4, (id, e) => events.push([id, e]), resolve);
    });
    await closed;
    expect(events).toEqual([[5, { a: 1 }], [6, { b: 2 }]]);
    const { url, init } = call(fetchImpl);
    expect(url).toBe('/api/events/stream?projectId=p%201');
    const headers = new Headers(init.headers);
    expect(headers.get('accept')).toBe('text/event-stream');
    expect(headers.get('last-event-id')).toBe('4');
    expect(headers.get('authorization')).toBe('Bearer tok');
  });

  it('stops quietly when unsubscribed, and tells the token owner about a 401', async () => {
    const a = setup(() => new Promise<Response>(() => undefined));
    const onClosed = vi.fn();
    const stop = a.client.subscribeProjectEvents('p1', 0, () => undefined, onClosed);
    stop();
    await new Promise((r) => setTimeout(r, 0));
    expect(onClosed).not.toHaveBeenCalled();

    const b = setup(() => json({ error: 'x' }, 401));
    const closed = new Promise<void>((resolve) => { b.client.subscribeProjectEvents('p1', 0, () => undefined, resolve); });
    await closed;
    expect(b.onUnauthorized).toHaveBeenCalled();
  });
});
