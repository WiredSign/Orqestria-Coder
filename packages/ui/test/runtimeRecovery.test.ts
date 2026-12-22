import { afterEach, describe, expect, it, vi } from 'vitest';
import { OrqestriaClient } from '../src/client/api';

afterEach(() => { vi.unstubAllGlobals(); });

describe('desktop recovery at the API boundary', () => {
  it('waits for recovery and retries a read once', async () => {
    let available = false;
    let reads = 0;
    const progress: boolean[] = [];
    const client = new OrqestriaClient({ token: 't', recoverRuntime: async () => { available = true; return true; } });
    client.onRuntimeRecovery = (recovering) => progress.push(recovering);
    vi.stubGlobal('fetch', async () => {
      reads++;
      if (!available) throw new TypeError('fetch failed');
      return Response.json([{ id: 'p1' }]);
    });
    await expect(client.projects()).resolves.toEqual([{ id: 'p1' }]);
    expect(reads).toBe(2);
    expect(progress).toEqual([true, false]);
  });

  it('preserves a cancelled catalog request without restarting the runtime', async () => {
    const controller = new AbortController();
    const recoverRuntime = vi.fn(async () => true);
    const client = new OrqestriaClient({ token: 't', recoverRuntime });
    const fetch = vi.fn(async (_url: string, init: RequestInit) => {
      expect(init.signal).toBe(controller.signal);
      controller.abort();
      throw controller.signal.reason;
    });
    vi.stubGlobal('fetch', fetch);
    await expect(client.catalogPackages({ locale: 'en' }, controller.signal)).rejects.toBe(controller.signal.reason);
    expect(recoverRuntime).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('does not send a request whose signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const recoverRuntime = vi.fn(async () => true);
    const client = new OrqestriaClient({ token: 't', recoverRuntime });
    const fetch = vi.fn(async () => Response.json([]));
    vi.stubGlobal('fetch', fetch);
    await expect(client.catalogPackages({ locale: 'en' }, controller.signal)).rejects.toBe(controller.signal.reason);
    expect(fetch).not.toHaveBeenCalled();
    expect(recoverRuntime).not.toHaveBeenCalled();
  });

  it('preserves cancellation while reading the response body', async () => {
    const controller = new AbortController();
    const recoverRuntime = vi.fn(async () => true);
    const client = new OrqestriaClient({ token: 't', recoverRuntime });
    vi.stubGlobal('fetch', async () => new Response(new ReadableStream({
      start(stream) {
        controller.abort();
        stream.error(controller.signal.reason);
      },
    })));
    await expect(client.repositoryFoundations({ locale: 'en' }, controller.signal)).rejects.toBe(controller.signal.reason);
    expect(recoverRuntime).not.toHaveBeenCalled();
  });

  it('does not restart for a fetch AbortError without an attached signal', async () => {
    const cancelled = new DOMException('The request was aborted', 'AbortError');
    const recoverRuntime = vi.fn(async () => true);
    const client = new OrqestriaClient({ token: 't', recoverRuntime });
    vi.stubGlobal('fetch', async () => { throw cancelled; });
    await expect(client.projects()).rejects.toBe(cancelled);
    expect(recoverRuntime).not.toHaveBeenCalled();
  });

  it('does not replay a catalog request cancelled while shared recovery is pending', async () => {
    const controller = new AbortController();
    let finish!: (ok: boolean) => void;
    let available = false;
    const recoverRuntime = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    const client = new OrqestriaClient({ token: 't', recoverRuntime });
    const fetch = vi.fn(async (_url: string, init: RequestInit) => {
      if (!available) throw new TypeError('offline');
      return Response.json(init.signal ? { packages: [] } : []);
    });
    vi.stubGlobal('fetch', fetch);
    const cancelled = client.catalogPackages({ locale: 'en' }, controller.signal);
    const active = client.projects();
    void cancelled.catch(() => undefined);
    await vi.waitFor(() => expect(recoverRuntime).toHaveBeenCalledTimes(1));
    controller.abort();
    available = true;
    finish(true);
    await expect(cancelled).rejects.toBe(controller.signal.reason);
    await expect(active).resolves.toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch.mock.calls.filter(([, init]) => init.signal)).toHaveLength(1);
  });

  it('passes the caller signal to the read retry after recovery', async () => {
    const controller = new AbortController();
    const client = new OrqestriaClient({ token: 't', recoverRuntime: async () => true });
    let requests = 0;
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      expect(init.signal).toBe(controller.signal);
      if (++requests === 1) throw new TypeError('offline');
      return Response.json({ packages: [] });
    });
    await expect(client.catalogPackages({ locale: 'en' }, controller.signal)).resolves.toEqual({ packages: [] });
    expect(requests).toBe(2);
  });

  it('never repeats a task creation whose response was lost', async () => {
    const saved: string[] = [];
    let recovered = false;
    const client = new OrqestriaClient({ token: 't', recoverRuntime: async () => { recovered = true; return true; } });
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      saved.push(JSON.parse(String(init.body)).title);
      throw new TypeError('response lost after commit');
    });
    await expect(client.createWorkItem('p', { type: 'task', title: 'Only once' })).rejects.toMatchObject({
      code: 'runtime_unreachable', details: { outcomeUnknown: true, recovered: true },
    });
    expect(recovered).toBe(true);
    expect(saved).toEqual(['Only once']);
  });

  it('also handles a connection lost while reading the response body', async () => {
    const client = new OrqestriaClient({ token: 't', recoverRuntime: async () => true });
    let writes = 0;
    vi.stubGlobal('fetch', async () => {
      writes++;
      return new Response(new ReadableStream({ start(controller) { controller.error(new TypeError('connection lost')); } }));
    });
    await expect(client.createWorkItem('p', { type: 'task', title: 'Keep draft' })).rejects.toMatchObject({
      code: 'runtime_unreachable', details: { outcomeUnknown: true, recovered: true },
    });
    expect(writes).toBe(1);
  });

  it('coalesces simultaneous failures into one recovery', async () => {
    let finish!: (ok: boolean) => void;
    let attempts = 0;
    let available = false;
    const progress: boolean[] = [];
    const client = new OrqestriaClient({ token: 't', recoverRuntime: () => { attempts++; return new Promise((resolve) => { finish = resolve; }); } });
    client.onRuntimeRecovery = (recovering) => progress.push(recovering);
    vi.stubGlobal('fetch', async () => {
      if (!available) return new Response('', { status: 503 });
      return Response.json([]);
    });
    const first = client.projects();
    const second = client.agents();
    void first.catch(() => undefined);
    void second.catch(() => undefined);
    await vi.waitFor(() => expect(attempts).toBe(1));
    available = true;
    finish(true);
    await expect(Promise.all([first, second])).resolves.toEqual([[], []]);
    expect(attempts).toBe(1);
    expect(progress).toEqual([true, false]);
  });

  it('stops after one retry even when the read still fails', async () => {
    let reads = 0;
    let recoveries = 0;
    const client = new OrqestriaClient({ token: 't', recoverRuntime: async () => { recoveries++; return true; } });
    vi.stubGlobal('fetch', async () => { reads++; throw new TypeError('offline'); });
    await expect(client.projects()).rejects.toMatchObject({ code: 'runtime_unreachable' });
    expect(reads).toBe(2);
    expect(recoveries).toBe(1);
  });

  it('does not restart for a valid server rejection', async () => {
    let recoveries = 0;
    const client = new OrqestriaClient({ token: 't', recoverRuntime: async () => { recoveries++; return true; } });
    vi.stubGlobal('fetch', async () => Response.json({ error: { code: 'busy', message: 'Busy' } }, { status: 503 }));
    await expect(client.projects()).rejects.toMatchObject({ code: 'busy', message: 'Busy' });
    expect(recoveries).toBe(0);
  });

  it('does not replay the GET that can start suggestion generation', async () => {
    let requests = 0;
    const client = new OrqestriaClient({ token: 't', recoverRuntime: async () => true });
    vi.stubGlobal('fetch', async () => { requests++; throw new TypeError('offline'); });
    await expect(client.hubSuggestions('p', 'a')).rejects.toMatchObject({ code: 'runtime_unreachable' });
    expect(requests).toBe(1);
  });

  it('reports a failed recovery without hiding the original connection failure', async () => {
    const progress: boolean[] = [];
    const client = new OrqestriaClient({ token: 't', recoverRuntime: async () => { throw new Error('IPC unavailable'); } });
    client.onRuntimeRecovery = (recovering) => progress.push(recovering);
    vi.stubGlobal('fetch', async () => { throw new TypeError('offline'); });
    await expect(client.createWorkItem('p', { type: 'task', title: 'Keep draft' })).rejects.toMatchObject({
      code: 'runtime_unreachable', details: { outcomeUnknown: true, recovered: false },
    });
    expect(progress).toEqual([true, false]);
  });
});
