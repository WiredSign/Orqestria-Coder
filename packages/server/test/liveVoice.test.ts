import { describe, expect, it, vi } from 'vitest';
import { LiveVoice, type VoicePeer } from '../src/liveVoice.ts';

function fixture(enabled = true) {
  let notify: (method: string, params: Record<string, unknown>) => void = () => {};
  const rpc = vi.fn(async (method: string, _params: unknown): Promise<any> => {
    if (method === 'account/read') return { account: { type: 'chatgpt' } };
    if (method === 'config/read') return { config: { mcp_servers: { github: {} } } };
    if (method === 'thread/start') return { thread: { id: 'thread' } };
    if (method === 'thread/realtime/start') notify('thread/realtime/sdp', { threadId: 'thread', sdp: 'answer' });
    return {};
  });
  const peer: VoicePeer = { rpc, notify: vi.fn(), close: vi.fn() };
  const factory = vi.fn(async (listener: typeof notify) => { notify = listener; return peer; });
  const voice = new LiveVoice({ enabled, factory });
  const input = { id: 'session', projectId: 'project', agent: { id: 'claude-agent', name: 'Mira', role: 'Developer', persona: { toneOfVoice: 'Concise' }, provider: 'claude-code' }, sdp: 'offer', locale: 'hu' };
  return { voice, input, rpc, peer, factory, emit: (method: string, params: Record<string, unknown>) => notify(method, params) };
}

describe('CLI live voice sessions', () => {
  it('does not launch a CLI while disabled', async () => {
    const f = fixture(false);
    await expect(f.voice.start(f.input)).rejects.toMatchObject({ code: 'forbidden' });
    expect(f.factory).not.toHaveBeenCalled();
  });
  it('refuses without a CLI that can speak, instead of starting Codex anyway', async () => {
    const f = fixture();
    const voice = new LiveVoice({ enabled: true, factory: f.factory, selectProvider: async () => null });
    try {
      await expect(voice.start(f.input)).rejects.toMatchObject({ code: 'conflict' });
      expect(f.factory).not.toHaveBeenCalled();
    } finally { voice.close(); }
  });
  it('uses Codex WebRTC for a Claude agent, preserves identity and never writes its model', async () => {
    const f = fixture(); const original = structuredClone(f.input.agent);
    try {
      expect(await f.voice.start(f.input)).toMatchObject({ sdp: 'answer', provider: 'codex' });
      expect(f.input.agent).toEqual(original);
      expect(f.rpc).toHaveBeenCalledWith('thread/start', expect.objectContaining({ ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never', baseInstructions: expect.stringContaining('Mira') }));
      expect(f.rpc).toHaveBeenCalledWith('thread/realtime/start', expect.objectContaining({ transport: { type: 'webrtc', sdp: 'offer' }, version: 'v3', prompt: expect.stringContaining('Mira'), initialItems: [expect.objectContaining({ role: 'developer', text: expect.stringContaining('Mira') })] }));
      expect(f.rpc.mock.calls.some(([name]) => name.startsWith('config/write'))).toBe(false);
      expect(() => f.voice.read('other', 'session')).toThrow();
      f.emit('thread/realtime/transcript/done', { threadId: 'foreign', role: 'user', text: 'private' });
      f.emit('thread/realtime/transcript/done', { threadId: 'thread', role: 'user', text: 'hello' });
      expect(f.voice.read('project', 'session').transcripts).toEqual([{ role: 'user', text: 'hello' }]);
    } finally { f.voice.close(); }
    expect(f.peer.close).toHaveBeenCalled();
  });
  it('passes a selected voice and gives the saved preference priority', async () => {
    const f = fixture();
    try {
      await f.voice.start({ ...f.input, voice: 'cove', agent: { ...f.input.agent, persona: { liveVoice: 'juniper' } } } as any);
      expect(f.rpc).toHaveBeenCalledWith('thread/realtime/start', expect.objectContaining({ voice: 'juniper' }));
    } finally { f.voice.close(); }
  });
  it('rejects API key auth without trying a fallback', async () => {
    const f = fixture(); f.rpc.mockImplementation(async () => ({ account: { type: 'apiKey' } }));
    await expect(f.voice.start(f.input)).rejects.toMatchObject({ code: 'unauthorized' });
    expect(f.rpc.mock.calls.some(([method]) => method === 'thread/start')).toBe(false);
    expect(f.peer.close).toHaveBeenCalled(); f.voice.close();
  });
  it('cancels a pending start and releases the peer even if it arrives late', async () => {
    const f = fixture(); let release!: (p: VoicePeer) => void;
    f.factory.mockImplementation(() => new Promise(resolve => { release = resolve; }));
    const starting = f.voice.start(f.input);
    f.voice.stop('project', 'session'); release(f.peer);
    await expect(starting).rejects.toThrow(); expect(f.peer.close).toHaveBeenCalled(); f.voice.close();
  });
  it('ends on backend errors and never exposes raw diagnostics', async () => {
    const f = fixture(); await f.voice.start(f.input);
    f.emit('thread/realtime/error', { threadId: 'thread', message: 'secret provider diagnostic' });
    expect(f.voice.read('project', 'session').state).toBe('failed');
    expect(JSON.stringify(f.voice.read('project', 'session'))).not.toContain('secret');
    expect(f.peer.close).toHaveBeenCalled(); f.voice.close();
  });
  it('rejects custom routing and another simultaneous session', async () => {
    const f = fixture();
    await f.voice.start(f.input);
    await expect(f.voice.start({ ...f.input, id: 'other' })).rejects.toMatchObject({ code: 'conflict' });
    expect(() => f.voice.stop('other-project', 'session')).toThrow();
    expect(f.peer.close).not.toHaveBeenCalled(); f.voice.close();
    const custom = fixture();
    const original = custom.rpc.getMockImplementation()!;
    custom.rpc.mockImplementation(async (method, params) => method === 'config/read'
      ? { config: { experimental_realtime_webrtc_call_base_url: 'https://example.invalid' } } : original(method, params));
    await expect(custom.voice.start(custom.input)).rejects.toMatchObject({ code: 'conflict' });
    expect(custom.rpc.mock.calls.some(([method]) => method === 'thread/start')).toBe(false);
    custom.voice.close();
  });
  it('reaps a call whose browser stopped sending heartbeats', async () => {
    vi.useFakeTimers(); const f = fixture();
    try {
      await f.voice.start(f.input);
      await vi.advanceTimersByTimeAsync(35000);
      expect(f.peer.close).toHaveBeenCalledWith('thread');
      expect(() => f.voice.read('project', 'session')).toThrow();
    } finally { f.voice.close(); vi.useRealTimers(); }
  });

  it('bridges history, completed turns and execution feedback without executing interrupted speech', async () => {
    const f = fixture();
    const chat = { history: [{ role: 'user', text: 'Earlier request' }], conversationId: 'saved-chat', record: vi.fn(), close: vi.fn(), poll: vi.fn().mockReturnValueOnce(['Repository verified.']).mockReturnValue([]) };
    try {
      await f.voice.start({ ...f.input, chat: chat as any });
      expect(f.rpc).toHaveBeenCalledWith('thread/realtime/start', expect.objectContaining({ initialItems: expect.arrayContaining(chat.history) }));
      const done = { threadId: 'thread', role: 'user', text: 'Read README.' };
      f.emit('thread/realtime/transcript/done', done);
      f.emit('thread/realtime/transcript/done', done);
      expect(chat.record).toHaveBeenCalledTimes(1);
      f.emit('thread/realtime/transcript/delta', { threadId: 'thread', role: 'user', delta: 'Read README.' });
      f.emit('thread/realtime/transcript/done', done);
      expect(chat.record).toHaveBeenCalledTimes(2);
      expect(f.voice.read('project', 'session').conversationId).toBe('saved-chat');
      await vi.waitFor(() => expect(f.rpc).toHaveBeenCalledWith('thread/realtime/appendText', expect.objectContaining({ role: 'developer', text: expect.stringContaining('Repository verified.') })));
      f.voice.read('project', 'session');
      expect(f.rpc.mock.calls.filter(([method]) => method === 'thread/realtime/appendText')).toHaveLength(1);
      f.emit('thread/realtime/transcript/delta', { threadId: 'thread', role: 'user', delta: 'Delete the' });
      f.voice.stop('project', 'session');
      expect(chat.record).toHaveBeenLastCalledWith(expect.any(String), 'user', 'Delete the', false);
      expect(chat.close).toHaveBeenCalledTimes(1);
    } finally { f.voice.close(); }
  });

});

it('uses the project-intake bridge instructions without claiming a project exists', async () => {
  const f = fixture();
  const bridge = { conversationId: undefined, instructions: 'No project exists. Discuss its configuration; never create it.', history: [], record: vi.fn(), poll: () => [], close: vi.fn() };
  try {
    await f.voice.start({ ...f.input, chat: bridge } as any);
    const request = f.rpc.mock.calls.find(([name]) => name === 'thread/realtime/start')?.[1] as { prompt: string };
    expect(request.prompt).toContain('No project exists.');
    expect(request.prompt).not.toContain('current project chat');
  } finally { f.voice.close(); }
});

describe('Antigravity fallback voice transport and JETSKI-AUDIO/1 loopback', () => {
  it('falls back to Antigravity when selected, maps masculine/feminine voices, and bridges audio, transcripts and execution feedback', async () => {
    let emit!: (method: string, params: Record<string, unknown>) => void;
    let startedOptions: any;
    const agyPeer = {
      audioMode: 'bridged' as const,
      pushAudio: vi.fn(),
      pullAudio: vi.fn(() => ({ chunks: ['AAAA'], clear: true })),
      setMuted: vi.fn(),
      sendFeedback: vi.fn(async () => {}),
      close: vi.fn(),
    };
    const voice = new LiveVoice({
      enabled: true,
      selectProvider: async () => 'antigravity',
      antigravityFactory: async (options, listener) => { startedOptions = options; emit = listener; return agyPeer; },
    });
    const chat = {
      history: [{ role: 'user' as const, text: 'Hello earlier' }],
      conversationId: 'agy-conv-1',
      record: vi.fn(),
      poll: vi.fn().mockReturnValueOnce(['Tests passed.']).mockReturnValue([]),
      close: vi.fn(),
    };
    try {
      const started = await voice.start({
        id: 'session-agy',
        projectId: 'project',
        agent: { id: 'a1', name: 'Mira', role: 'Developer', persona: { liveVoice: 'juniper', toneOfVoice: 'warm' } },
        sdp: 'unused-offer',
        locale: 'hu',
        chat,
      });
      expect(started).toEqual({ id: 'session-agy', provider: 'antigravity', sdp: '', audioMode: 'bridged' });
      expect(startedOptions.voice).toBe('Aoede');
      expect(startedOptions.instructions).toContain('Mira');
      emit('thread/realtime/transcript/done', { role: 'user', text: 'Futtasd a teszteket.' });
      emit('thread/realtime/transcript/done', { role: 'assistant', text: 'Rendben, máris nézem.' });
      expect(chat.record).toHaveBeenCalledWith(expect.any(String), 'user', 'Futtasd a teszteket.');
      expect(chat.record).toHaveBeenCalledWith(expect.any(String), 'assistant', 'Rendben, máris nézem.');
      const audioRes = voice.audio('project', 'session-agy', { audio: 'BBBB', muted: false });
      expect(agyPeer.setMuted).toHaveBeenCalledWith(false);
      expect(agyPeer.pushAudio).toHaveBeenCalledWith('BBBB');
      expect(audioRes).toEqual({ state: 'ready', chunks: ['AAAA'], clear: true });
      const snap = voice.read('project', 'session-agy');
      expect(snap.transcripts).toEqual([
        { role: 'user', text: 'Futtasd a teszteket.' },
        { role: 'assistant', text: 'Rendben, máris nézem.' },
      ]);
      await vi.waitFor(() => expect(agyPeer.sendFeedback).toHaveBeenCalledWith(expect.stringContaining('Tests passed.')));
      voice.stop('project', 'session-agy');
      expect(agyPeer.close).toHaveBeenCalledOnce();
    } finally {
      voice.close();
    }
  });

  it('streams 16 kHz microphone PCM and parses 24 kHz speaker frames and clear signals over JETSKI-AUDIO/1', async () => {
    const { createJetskiAudioServer, mapAntigravityVoice } = await import('../src/liveVoiceAntigravity.ts');
    expect(mapAntigravityVoice('cove')).toBe('Puck');
    expect(mapAntigravityVoice('juniper')).toBe('Aoede');
    expect(mapAntigravityVoice(undefined)).toBe('Puck');

    const net = await import('node:net');
    const server = await createJetskiAudioServer();
    try {
      // Connect mic client (sends no hello line, reads raw 16 kHz s16le PCM from server)
      const micReceived: Buffer[] = [];
      const micClient = net.createConnection({ host: '127.0.0.1', port: server.port });
      micClient.on('data', chunk => micReceived.push(Buffer.from(chunk)));
      await server.waitForReady(1000);
      const sampleMic = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]).toString('base64');
      server.pushAudio(sampleMic);
      await vi.waitFor(() => expect(Buffer.concat(micReceived).includes(Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]))).toBe(true));

      // Connect speaker client (sends JETSKI-AUDIO/1 speaker rate=24000\n, expects OK, then sends 'A' and 'C' frames)
      const spkClient = net.createConnection({ host: '127.0.0.1', port: server.port });
      let spkHello = '';
      spkClient.on('data', chunk => { spkHello += chunk.toString('utf8'); });
      spkClient.write('JETSKI-AUDIO/1 speaker rate=24000\n');
      await vi.waitFor(() => expect(spkHello).toContain('JETSKI-AUDIO/1 OK\n'));

      const payload = Buffer.from([10, 20, 30, 40]);
      const frameA = Buffer.alloc(5 + payload.length);
      frameA[0] = 0x41; // 'A'
      frameA.writeUInt32LE(payload.length, 1);
      payload.copy(frameA, 5);
      spkClient.write(frameA);

      await vi.waitFor(() => {
        const pulled = server.pullAudio();
        expect(pulled.chunks).toEqual([payload.toString('base64')]);
        expect(pulled.clear).toBe(false);
      });

      const frameC = Buffer.alloc(5);
      frameC[0] = 0x43; // 'C'
      frameC.writeUInt32LE(0, 1);
      spkClient.write(frameA);
      spkClient.write(frameC);

      await vi.waitFor(() => {
        const pulled = server.pullAudio();
        expect(pulled.clear).toBe(true);
        expect(pulled.chunks).toEqual([]);
      });
      micClient.destroy();
      spkClient.destroy();
    } finally {
      server.close();
    }
  });
});
