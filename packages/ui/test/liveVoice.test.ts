import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveVoiceDialog } from '../app/liveVoice';
import { ReplyTyping } from '../app/replyTyping';
import { m } from '@orqestria/i18n';

function fixture(extra: { workMode?: 'team' | 'quick' } = {}) {
  const track = { enabled: true, stop: vi.fn() };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const peer = { connectionState: 'new', onconnectionstatechange: null as null | (() => void), ontrack: null as null | ((event: any) => void),
    addTrack: vi.fn(), createDataChannel: vi.fn(() => ({ close: vi.fn() })),
    createOffer: vi.fn(async () => ({ type: 'offer', sdp: 'offer' })), setLocalDescription: vi.fn(async () => {}),
    setRemoteDescription: vi.fn(async () => {}), close: vi.fn() };
  vi.stubGlobal('RTCPeerConnection', class { constructor() { return peer; } });
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: vi.fn(async () => stream) } });
  const request = vi.fn(async (method: string, _path?: string): Promise<any> => method === 'POST' ? { sdp: 'answer', provider: 'codex' } : { state: 'ready', transcripts: [] as Array<{ role: string; text: string }> });
  const dialog = new LiveVoiceDialog({ client: { request } as any, projectId: 'project', agent: { id: 'claude', name: 'Mira', role: 'Developer', avatarUrl: null }, onClose: vi.fn(), ...extra });
  return { dialog, peer, request, track };
}
afterEach(() => { document.body.replaceChildren(); vi.unstubAllGlobals(); });
describe('live voice dialog', () => {
  it('sends the quick work mode with the call, and nothing for the full team', async () => {
    const quick = fixture({ workMode: 'quick' }); await quick.dialog.open();
    expect(quick.request).toHaveBeenCalledWith('POST', '/api/projects/project/live-voice', expect.objectContaining({ workMode: 'quick' }));
    quick.dialog.close(); document.body.replaceChildren();
    const team = fixture({ workMode: 'team' }); await team.dialog.open();
    expect(team.request).toHaveBeenCalledWith('POST', '/api/projects/project/live-voice', expect.not.objectContaining({ workMode: expect.anything() }));
    team.dialog.close();
  });
  it('keeps microphone disabled until WebRTC connects and stops it when closed', async () => {
    const f = fixture(); await f.dialog.open();
    expect(f.track.enabled).toBe(false);
    expect(f.request).toHaveBeenCalledWith('POST', '/api/projects/project/live-voice', expect.objectContaining({ agentId: 'claude', sdp: 'offer' }));
    expect(document.body.textContent).not.toContain(m.live_poc_listening());
    f.peer.connectionState = 'connected'; f.peer.onconnectionstatechange?.();
    expect(f.track.enabled).toBe(true);
    expect(document.body.textContent).not.toContain(m.live_poc_listening());
    expect(document.body.textContent).not.toContain(m.live_poc_scope());
    const mute = document.querySelector<HTMLButtonElement>('[data-voice-mute]')!;
    mute.click(); expect(f.track.enabled).toBe(false);
    f.dialog.close(); expect(f.track.stop).toHaveBeenCalled(); expect(f.peer.close).toHaveBeenCalled();
  });
  it('renders measured input and output waves, ignores muted input and clears silence', async () => {
    let frame = (_time: number) => {}; let time = 0;
    const tick = () => { time += 16; frame(time); };
    vi.stubGlobal('requestAnimationFrame', (callback: (time: number) => void) => { frame = callback; return 1; });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    const levels = [0, 0];
    let index = 0;
    const close = vi.fn(async () => {});
    vi.stubGlobal('AudioContext', class {
      createAnalyser() { const channel = index++; return { fftSize: 256, frequencyBinCount: 128, getByteFrequencyData: (data: Uint8Array) => { data.fill(0); if (levels[channel]! > 0) data.fill(220, 0, 12); }, getByteTimeDomainData: (data: Uint8Array) => data.fill(128 + levels[channel]!), disconnect: vi.fn() }; }
      createMediaStreamSource() { return { connect: vi.fn(), disconnect: vi.fn() }; }
      resume = async () => {}; close = close;
    });
    vi.stubGlobal('MediaStream', class {});
    vi.stubGlobal('Audio', class { autoplay = false; paused = true; muted = false; volume = 1; play = async () => { this.paused = false; }; pause() { this.paused = true; } });
    const f = fixture();
    try {
      await f.dialog.open();
      f.peer.connectionState = 'connected'; f.peer.onconnectionstatechange?.();
      f.peer.ontrack?.({ track: {} }); tick();
      const shell = document.querySelector<HTMLElement>('.voice-mode-shell')!;
      expect(document.querySelector('.voice-mode-waveform')).not.toBeNull();
      levels[0] = 24; tick();
      expect(shell.dataset.voiceSource).toBe('input');
      const bars = [...document.querySelectorAll<HTMLElement>('.voice-mode-waveform span')];
      expect(bars).toHaveLength(256);
      const heights = () => bars.map(bar => parseFloat(bar.style.height));
      expect(heights()[127]).toBeGreaterThan(15); // A syllable is visible within one frame.
      expect(heights()[127]).toBeLessThan(30); // Still ease into the peak.
      expect(heights()[127]).toBe(heights()[128]);
      expect(heights()[0]).toBe(2); // Low speech frequencies grow from the centre, not every bar.
      expect(Number(shell.style.getPropertyValue('--voice-level'))).toBeLessThan(.08);
      for (let i = 0; i < 5; i++) tick();
      expect(heights()[127]).toBeGreaterThan(50); // Speech uses the taller waveform.
      expect(Math.max(...heights())).toBeLessThanOrEqual(72);
      levels[1] = 32; tick();
      expect(shell.dataset.voiceSource).toBe('input');
      document.querySelector<HTMLButtonElement>('[data-voice-mute]')!.click(); tick();
      expect(shell.dataset.voiceSource).toBe('output');
      levels[1] = 0; tick();
      const fading = Number(shell.style.getPropertyValue('--voice-level'));
      expect(fading).toBeGreaterThan(0); // Release gently instead of snapping flat.
      for (let i = 0; i < 240; i++) tick();
      expect(shell.dataset.voiceSource).toBe('none');
      expect(Number(shell.style.getPropertyValue('--voice-level'))).toBeLessThan(.001);
      expect(Math.max(...heights())).toBeLessThan(2.01);
    } finally { f.dialog.close(); }
    expect(close).toHaveBeenCalledOnce();
  });
  it('types both speakers progressively without replaying unchanged transcripts', async () => {
    vi.useFakeTimers();
    const enabled = vi.spyOn(ReplyTyping, 'enabled').mockReturnValue(true);
    const f = fixture();
    const transcripts = [{ role: 'user', text: 'Szia, szeretnék beszélgetni a projektről.' }, { role: 'assistant', text: 'Szia! Mondd el, melyik részét nézzük meg először.' }];
    f.request.mockImplementation(async method => method === 'POST' ? { sdp: 'answer', provider: 'codex' } : { state: 'ready', transcripts });
    try {
      await f.dialog.open(); await Promise.resolve();
      const rows = [...document.querySelectorAll('.voice-mode-transcript p')];
      expect(rows).toHaveLength(2);
      expect(rows[0]!.textContent).not.toContain(transcripts[0]!.text);
      expect(rows[1]!.textContent).not.toContain(transcripts[1]!.text);
      await vi.advanceTimersByTimeAsync(150);
      const partial = rows[1]!.querySelector('.voice-mode-transcript-text')!.textContent!;
      expect(partial.length).toBeGreaterThan(0);
      expect(partial.length).toBeLessThan(transcripts[1]!.text.length);
      await vi.advanceTimersByTimeAsync(5000);
      expect(rows[1]!.textContent).toContain(transcripts[1]!.text);
      transcripts.push({ role: 'user', text: 'Köszönöm, folytassuk az első résszel.' });
      await vi.advanceTimersByTimeAsync(1000);
      expect(document.querySelector('.voice-mode-transcript p')).toBe(rows[1]);
      expect(rows[1]!.textContent).toContain(transcripts[1]!.text);
    } finally { f.dialog.close(); enabled.mockRestore(); vi.useRealTimers(); }
  });
  it.each([
    ['/agents/leo.webp', undefined, 'cove'],
    ['/agents/ava.webp', undefined, 'juniper'],
    ['/agents/leo.webp', 'juniper', 'juniper'],
    ['/uploads/custom.png', undefined, undefined],
  ])('selects the voice for %s with override %s', async (avatarUrl, liveVoice, expected) => {
    const f = fixture();
    const dialog = new LiveVoiceDialog({ client: { request: f.request } as any, projectId: 'project', agent: { id: 'agent', name: 'Agent', role: 'Developer', avatarUrl, persona: { liveVoice } } as any, onClose() {} });
    try {
      await dialog.open();
      const body = f.request.mock.calls.find(([method]) => method === 'POST') as any;
      expect(body[2].voice).toBe(expected);
    } finally { dialog.close(); }
  });
  it('releases a microphone that resolves after the dialog was closed', async () => {
    const f = fixture(); let resolve!: (stream: MediaStream) => void;
    vi.mocked(navigator.mediaDevices.getUserMedia).mockImplementation(() => new Promise(r => { resolve = r; }));
    const open = f.dialog.open(); f.dialog.close();
    resolve({ getTracks: () => [f.track], getAudioTracks: () => [f.track] } as unknown as MediaStream); await open;
    expect(f.track.stop).toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalledWith('POST', expect.anything(), expect.anything());
  });
  it('identifies a stalled microphone before contacting Codex and releases a late stream', async () => {
    vi.useFakeTimers();
    const f = fixture(); let resolve!: (stream: MediaStream) => void;
    vi.mocked(navigator.mediaDevices.getUserMedia).mockImplementation(() => new Promise(r => { resolve = r; }));
    try {
      const opening = f.dialog.open();
      expect(document.body.textContent).toContain('Opening microphone');
      await vi.advanceTimersByTimeAsync(45000);
      expect(document.querySelector('[role="alert"]')?.textContent).toContain('The microphone did not respond');
      expect(f.request).not.toHaveBeenCalled();
      resolve({ getTracks: () => [f.track], getAudioTracks: () => [f.track] } as unknown as MediaStream);
      await opening;
      expect(f.track.stop).toHaveBeenCalledOnce();
    } finally { f.dialog.close(); vi.useRealTimers(); }
  });
  it('shows connection failures without leaving the microphone active', async () => {
    const f = fixture(); f.request.mockRejectedValue(new Error('offline'));
    await f.dialog.open(); expect(f.track.stop).toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(m.live_poc_error()); f.dialog.close();
  });
  it('connects Antigravity bridged audio without WebRTC answer, drives output waveform spikes, and flushes on barge-in', async () => {
    let frame = (_time: number) => {}; let time = 0;
    const tick = () => { time += 16; frame(time); };
    vi.stubGlobal('requestAnimationFrame', (callback: (time: number) => void) => { frame = callback; return 1; });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    const levels = [0, 0];
    let index = 0;
    const stoppedSources: number[] = [];
    vi.stubGlobal('AudioContext', class {
      currentTime = 0;
      sampleRate = 16000;
      destination = {};
      createAnalyser() {
        const channel = index++;
        return {
          fftSize: 256,
          frequencyBinCount: 128,
          connect: vi.fn(),
          disconnect: vi.fn(),
          getByteFrequencyData: (data: Uint8Array) => { data.fill(0); if (levels[channel]! > 0) data.fill(200, 0, 16); },
          getByteTimeDomainData: (data: Uint8Array) => data.fill(128 + levels[channel]!),
        };
      }
      createMediaStreamSource() { return { connect: vi.fn(), disconnect: vi.fn() }; }
      createGain() { return { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }; }
      createScriptProcessor() { return { connect: vi.fn(), disconnect: vi.fn(), onaudioprocess: null }; }
      createBuffer(_channels: number, length: number, sampleRate: number) {
        return { duration: length / sampleRate, getChannelData: () => new Float32Array(length) };
      }
      createBufferSource() {
        const id = stoppedSources.length + 1;
        return { buffer: null, onended: null as null | (() => void), connect: vi.fn(), start: vi.fn(), stop: vi.fn(() => { stoppedSources.push(id); }) };
      }
      resume = async () => {};
      close = async () => {};
    });
    const f = fixture();
    const pcmChunk = btoa(String.fromCharCode(0, 64, 0, 64, 0, 64, 0, 64));
    let audioPollCount = 0;
    f.request.mockImplementation(async (method: string, path = '') => {
      if (method === 'POST' && path.endsWith('/live-voice')) {
        return { id: 'agy-1', provider: 'antigravity', sdp: '', audioMode: 'bridged' };
      }
      if (method === 'POST' && path.endsWith('/audio')) {
        audioPollCount++;
        return audioPollCount === 1
          ? { state: 'ready', chunks: [pcmChunk], clear: false }
          : { state: 'ready', chunks: [], clear: true };
      }
      return { state: 'ready', transcripts: [] };
    });
    try {
      await f.dialog.open();
      expect(f.peer.setRemoteDescription).not.toHaveBeenCalled();
      expect(f.peer.close).toHaveBeenCalledOnce();
      expect(f.track.enabled).toBe(true);
      const shell = document.querySelector<HTMLElement>('.voice-mode-shell')!;
      expect(shell.dataset.state).toBe('listening');
      tick();
      levels[1] = 28;
      tick();
      expect(shell.dataset.voiceSource).toBe('output');
      const bars = [...document.querySelectorAll<HTMLElement>('.voice-mode-waveform span')];
      expect(parseFloat(bars[127]!.style.height)).toBeGreaterThan(10);
      await vi.waitFor(() => expect(audioPollCount).toBeGreaterThanOrEqual(2));
      expect(stoppedSources.length).toBeGreaterThanOrEqual(1);
    } finally {
      f.dialog.close();
    }
  });
});
