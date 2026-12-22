import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { createHttpServer } from '../src/http.ts';
import { LiveVoice } from '../src/liveVoice.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

describe('live voice HTTP boundary', () => {
  it('requires owner auth, a real project and active agent, rejects model overrides and never caches SDP', async () => {
    // Preserve this fixture, including its database. No cleanup/delete operation.
    const dir = scratchDir(); const runtime = makeRuntime(dir);
    const token = randomUUID(); const server = createHttpServer(runtime, { token });
    const start = vi.spyOn(LiveVoice.prototype, 'start').mockImplementation(async input => ({ id: input.id, provider: 'codex', sdp: 'test-answer' }));
    try {
      await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const project = await runtime.projects.register({ repoPath: await makeRepo(dir), name: 'Voice fixture' }, 'user');
      const agent = runtime.agents.create({ name: 'Mira voice fixture', role: 'Developer', provider: 'claude-code' }, 'user');
      const preferenceHeaders = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
      const preferenceUrl = `${base}/api/agents/${agent.id}`;
      expect((await fetch(preferenceUrl, { method: 'PATCH', headers: preferenceHeaders, body: JSON.stringify({ persona: { liveVoice: 'juniper' } }) })).status).toBe(200);
      expect(runtime.agents.get(agent.id).persona.liveVoice).toBe('juniper');
      expect((await fetch(preferenceUrl, { method: 'PATCH', headers: preferenceHeaders, body: JSON.stringify({ persona: { liveVoice: 'invalid' } }) })).status).toBe(400);
      const endpoint = `${base}/api/projects/${project.id}/live-voice`;
      const body = { id: randomUUID(), agentId: agent.id, sdp: 'test-offer', voice: 'cove' };
      const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() };
      expect((await fetch(`${base}/api/live-voice`)).status).toBe(401);
      expect(await (await fetch(`${base}/api/live-voice`, { headers })).json()).toMatchObject({ enabled: true });
      expect((await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).status).toBe(401);
      expect((await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify({ ...body, model: 'claude' }) })).status).toBe(400);
      expect((await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify({ ...body, agentId: 'missing' }) })).status).toBe(404);
      for (let i = 0; i < 2; ++i) expect((await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(body) })).status).toBe(200);
      expect(start.mock.calls[0]?.[0].chat).toBeDefined();
      expect(start).toHaveBeenCalledTimes(2); // No generic idempotency persistence for SDP.
      expect(start.mock.calls[0]?.[0].voice).toBe('cove');
      expect(start.mock.calls[0]?.[0].agent.persona.liveVoice).toBe('juniper');
      expect(start.mock.calls[0]?.[0].agent.name).toBe('Mira voice fixture');
      expect(runtime.agents.get(agent.id).provider).toBe('claude-code');
      expect((await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify({ ...body, id: randomUUID(), agentId: 'cortex' }) })).status).toBe(200);
      expect(start.mock.calls.at(-1)?.[0].agent.name).toBe('Cortex');
    } finally {
      start.mockRestore(); server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve())); runtime.close();
    }
  });
});
