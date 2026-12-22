/** The real routes and owner authentication, without a runtime database or provider processes. */
import type { AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
import { createHttpServer } from '../src/http.ts';
import type { Runtime } from '../src/runtime.ts';

it('requires owner authority for browser activity, non-cacheable previews and opening a session', async () => {
  const listening = { listening() {} };
  const row = { id: 'session-1', projectId: 'p1', agentName: 'Ada', title: 'Review sources' };
  const browser = { ...listening, activity: vi.fn(() => [row]), previewSession: vi.fn(async () => ({ image: 'cG5n' })), showSession: vi.fn(async () => {}) };
  const runtime = {
    browser, publish: { ownerTokenVersion: 0, agent: listening, hostingAgent: listening }, power: { assertEnabled() {} },
    images: listening, documents: listening, mediaAccess: listening, dbhub: listening, roadmapAgent: listening,
    catalogAgent: listening, expert: listening, dynamicConfig: listening, phaseResult: listening, scheduledTaskAgent: listening, workStatusAgent: listening, applicationAgent: listening,
  } as unknown as Runtime;
  const server = createHttpServer(runtime, { token: 'preview-owner-token' });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    for (const path of ['/api/browser/sessions', '/api/browser/sessions/session-1/preview']) {
      expect((await fetch(base + path)).status).toBe(401);
      expect((await fetch(base + path, { headers: { Authorization: 'Bearer run-token' } })).status).toBe(401);
    }
    expect((await fetch(`${base}/api/browser/sessions/session-1/show`, { method: 'POST' })).status).toBe(401);
    expect(browser.activity).not.toHaveBeenCalled();
    expect(browser.previewSession).not.toHaveBeenCalled();
    expect(browser.showSession).not.toHaveBeenCalled();
    const headers = { Authorization: 'Bearer preview-owner-token' };
    expect(await (await fetch(`${base}/api/browser/sessions`, { headers })).json()).toEqual([row]);
    const preview = await fetch(`${base}/api/browser/sessions/session-1/preview`, { headers });
    expect(preview.status).toBe(200);
    expect(preview.headers.get('cache-control')).toBe('no-store');
    expect(await preview.json()).toEqual({ image: 'cG5n' });
    expect(browser.previewSession).toHaveBeenCalledWith(row.id);
    expect((await fetch(`${base}/api/browser/sessions/session-1/show`, { method: 'POST', headers })).status).toBe(200);
    expect(browser.showSession).toHaveBeenCalledWith(row.id);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
