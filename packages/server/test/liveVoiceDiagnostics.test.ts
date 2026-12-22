/** A live voice that cannot connect says why in the runtime log, which a problem report carries. */
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createVoicePeer, LiveVoice, type VoicePeer } from '../src/liveVoice.ts';
import { createAntigravityVoicePeer } from '../src/liveVoiceAntigravity.ts';

const input = { id: 's', projectId: 'p', agent: { id: 'a', name: 'Mira', role: 'Developer', persona: {} }, sdp: 'offer', locale: 'en' };
const KEY = `sk-${'a1b2c3d4'.repeat(4)}`;
const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const undo of cleanups.splice(0).reverse()) await undo(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

const logged = () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  return () => warn.mock.calls.map(call => call.join(' ')).filter(line => line.startsWith('[live-voice]'));
};
/** A program of that name, first on PATH, standing in for the person's CLI. */
async function fakeCli(name: string, script: string): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'orq-voice-cli-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, name), `#!/usr/bin/env node\n${script}\n`);
  await chmod(join(dir, name), 0o755);
  vi.stubEnv('PATH', `${dir}${delimiter}${process.env.PATH}`);
}
function service(factory: ConstructorParameters<typeof LiveVoice>[0]) {
  const voice = new LiveVoice(factory);
  cleanups.push(() => voice.close());
  return voice;
}

describe.skipIf(process.platform === 'win32')('live voice failures in the log', () => {
  it('names the step and what Codex answered, redacted, while the person sees the plain message', async () => {
    await fakeCli('codex', `require('readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method } = JSON.parse(line);
      if (id === undefined) return;
      const result = method === 'account/read' ? { account: { type: 'chatgpt' } } : method === 'config/read' ? { config: {} }
        : method === 'thread/start' ? { thread: { id: 't' } } : {};
      process.stdout.write(JSON.stringify(method === 'thread/realtime/start'
        ? { id, error: { code: -32600, message: 'realtime is not enabled for ${KEY}' } } : { id, result }) + '\\n');
    });`);
    const lines = logged();
    const error = await service({ enabled: true, factory: createVoicePeer }).start(input).catch((e: Error) => e) as Error;
    expect(error.message).not.toContain('realtime is not enabled');
    expect(lines().join('\n')).toContain('thread/realtime/start');
    expect(lines().join('\n')).toContain('realtime is not enabled');
    expect(lines().join('\n')).not.toContain(KEY);
  });
  it('keeps the exit code and the end of stderr when Codex dies', async () => {
    await fakeCli('codex', `process.stdin.once('data', () => { process.stderr.write('Error loading configuration: Permission denied ${KEY}\\n', () => process.exit(7)); });`);
    const lines = logged();
    await expect(service({ enabled: true, factory: createVoicePeer }).start(input)).rejects.toMatchObject({ code: 'internal_error' });
    expect(lines().join('\n')).toMatch(/exit 7.*Error loading configuration: Permission denied/);
    expect(lines().join('\n')).not.toContain(KEY);
  });
  it('keeps the exit code and the last screen when Antigravity stops before it listens', async () => {
    await fakeCli('agy', `process.stdout.write('voice is not available on this account\\n'); setTimeout(() => process.exit(3), 200);`);
    const lines = logged();
    await expect(service({ enabled: true, selectProvider: async () => 'antigravity', antigravityFactory: (options, listener) => createAntigravityVoicePeer({ voice: 'cove', instructions: options.instructions, history: [] }, listener) })
      .start(input)).rejects.toMatchObject({ code: 'internal_error' });
    expect(lines().join('\n')).toContain('antigravity');
    expect(lines().join('\n')).toContain('voice is not available on this account');
  });
});

describe('live voice failures after the start', () => {
  function connected() {
    let emit!: (method: string, params: Record<string, unknown>) => void;
    const peer: VoicePeer = { notify: vi.fn(), close: vi.fn(), rpc: async (method) => {
      if (method === 'account/read') return { account: { type: 'chatgpt' } };
      if (method === 'config/read') return { config: {} };
      if (method === 'thread/start') return { thread: { id: 't' } };
      if (method === 'thread/realtime/start') emit('thread/realtime/sdp', { threadId: 't', sdp: 'answer' });
      return {};
    } };
    return { voice: service({ enabled: true, factory: async (listener) => { emit = listener; return peer; } }), emit: (m: string, p: Record<string, unknown>) => emit(m, p) };
  }
  it('logs a realtime error without telling the page its text', async () => {
    const lines = logged(); const f = connected();
    await f.voice.start(input);
    f.emit('thread/realtime/error', { threadId: 't', message: `upstream 403 ${KEY}` });
    expect(lines().join('\n')).toContain('upstream 403');
    expect(lines().join('\n')).not.toContain(KEY);
    expect(JSON.stringify(f.voice.read('p', 's'))).not.toContain('403');
  });
  it('logs nothing when the person ends the call', async () => {
    const lines = logged(); const f = connected();
    await f.voice.start(input);
    f.voice.stop('p', 's');
    expect(lines()).toEqual([]);
  });
});
