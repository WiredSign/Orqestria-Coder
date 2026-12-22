import { mkdtempSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { AppendInput } from '../src/events.ts';
import { SecretStore } from '../src/secrets.ts';
import { MediaService } from '../src/media/service.ts';

function fixture(http = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify({ name: 'models/gemini-3.8-flash-tts' })))) {
  const home = mkdtempSync(join(tmpdir(), 'orq-media-test-'));
  const events: AppendInput[] = [];
  const deps = { home, secrets: new SecretStore(join(home, 'secrets')), projects: { get: (id: string) => { if (!['p1', 'p2'].includes(id)) throw new Error('missing'); return { status: 'active', repoPath: home }; } },
    events: { append: (event: typeof events[number]) => { events.push(event); return event; }, matching: (projectId: string, type: string, field: string, value: string) => events.filter(e => e.projectId === projectId && e.type === type && e.payload[field] === value) }, fetch: http };
  const service = new MediaService(deps);
  const ctx = { projectId: 'p1', agentId: 'agent', owner: { type: 'conversation' as const, id: 'chat' }, cwd: home, mode: 'workspace_write' as const, readOnly: false };
  return { home, events, http, service, deps, ctx };
}
const KEY = 'test-secret-Gemini-12345';
function audio() {
  const wav = Buffer.alloc(48); wav.write('RIFF'); wav.writeUInt32LE(40, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(24000, 24); wav.writeUInt32LE(48000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(4, 40);
  return { steps: [{ type: 'model_output', content: [{ type: 'audio', mime_type: 'audio/wav', data: wav.toString('base64') }] }] };
}

describe('private media connections', () => {
  it('tests before saving, persists only a secret reference and never publishes a key', async () => {
    const f = fixture();
    expect(f.service.view('p1').gemini.configured).toBe(false);
    const view = await f.service.saveGemini('p1', KEY);
    expect(view.gemini.configured).toBe(true);
    expect(view.gemini.testedAt).toBeTruthy();
    expect(f.service.view('p2').gemini.configured).toBe(false);
    expect(JSON.stringify([view, f.events])).not.toContain(KEY);
    expect(readFileSync(join(f.home, 'media/connections.json'), 'utf8')).not.toContain(KEY);
    expect(new MediaService(f.deps).view('p1').gemini.configured).toBe(true);
    const secretFile = join(f.home, 'secrets', readdirSync(join(f.home, 'secrets'))[0]!);
    expect(statSync(secretFile).mode & 0o777).toBe(0o600);
    expect(f.http.mock.calls[0]?.[0]).not.toContain(KEY);
  });
  it('keeps a working connection when a replacement fails and sanitizes upstream errors', async () => {
    const f = fixture(); await f.service.saveGemini('p1', KEY);
    f.http.mockImplementation(async () => new Response('rejected '+KEY, { status: 401 }));
    await expect(f.service.saveGemini('p1', 'replacement-key-invalid')).rejects.not.toThrow(KEY);
    expect(f.service.view('p1').gemini.configured).toBe(true);
    f.service.removeGemini('p1');
    expect(f.service.view('p1').gemini.configured).toBe(false);
  });
  it('does not resurrect a disconnected connection after an in-flight test', async () => {
    const f = fixture(); await f.service.saveGemini('p1', KEY);
    let finish!: (response: Response) => void;
    f.http.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const pending = f.service.testGemini('p1');
    f.service.removeGemini('p1');
    finish(new Response(JSON.stringify({ name: 'models/gemini-3.8-flash-tts' })));
    await expect(pending).rejects.toThrow();
    expect(f.service.view('p1').gemini.configured).toBe(false);
  });
  it('records a deduplicated connection card request, never a chat message', () => {
    const f = fixture();
    const first = f.service.requestConnection(f.ctx, 'gemini');
    expect(f.service.requestConnection(f.ctx, 'gemini').id).toBe(first.id);
    expect(f.events).toHaveLength(1);
    expect(f.events[0]?.type).toBe('media.connection_requested');
    expect(f.service.requests('p1', f.ctx.owner)).toHaveLength(1);
    expect(f.service.requests('p2', f.ctx.owner)).toHaveLength(0);
  });
  it('generates an actual WAV in an owned folder and rejects readonly calls', async () => {
    const f = fixture(); await f.service.saveGemini('p1', KEY);
    f.http.mockImplementation(async () => new Response(JSON.stringify(audio())));
    const result = await f.service.speechGenerate(f.ctx, { text: 'Szia!', voice: 'Kore' });
    expect(readFileSync(result.path).subarray(0, 4).toString()).toBe('RIFF');
    expect(result.path.startsWith(realpathSync(f.home)+'/')).toBe(true);
    const before = f.http.mock.calls.length;
    await expect(f.service.speechGenerate({ ...f.ctx, readOnly: true, mode: 'read_only' }, { text: 'Szia!' })).rejects.toThrow();
    expect(f.http.mock.calls.length).toBe(before);
    expect(JSON.stringify(f.events)).not.toContain(KEY);
  });
  it('does not write fake audio or retry a failed paid request', async () => {
    const f = fixture(); await f.service.saveGemini('p1', KEY);
    f.http.mockImplementation(async () => new Response(JSON.stringify({ steps: [] })));
    await expect(f.service.speechGenerate(f.ctx, { text: 'Szia!' })).rejects.toThrow();
    expect(f.http).toHaveBeenCalledTimes(2);
    expect(readdirSync(f.home).some(name => name.startsWith('media-output-'))).toBe(false);
  });
});
