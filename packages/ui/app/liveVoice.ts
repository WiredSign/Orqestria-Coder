import { cortexEntity, gooeyFilter } from './cortexEntity';
import '../src/agentHub.css';
/** ContentTrail's voice overlay, using the authenticated local Codex bridge. */
import { ReplyTyping } from './replyTyping';
import { GALLERY } from './agentSuggest';
import { m } from '@orqestria/i18n';
import { ApiError, type Autonomy, type OrqestriaClient, type WorkMode } from '../src/client/api';
import { h, icon, initial } from '../src/dom';
import '../src/liveVoice.css';

interface Options {
  client: Pick<OrqestriaClient, 'request'>;
  projectId?: string;
  intakeId?: string;
  conversationId?: string;
  autonomy?: Autonomy;
  workMode?: WorkMode;
  prompt?: string;
  onConversation?: (id: string) => void;
  agent: { id: string; name: string; role: string; avatarUrl: string | null; persona?: { liveVoice?: 'juniper' | 'cove' } };
  onClose: () => void;
}
interface Snapshot { conversationId?: string; error?: string; state: 'starting' | 'ready' | 'closed' | 'failed'; transcripts: Array<{ role: string; text: string }> }
export class LiveVoiceDialog {
  private readonly id = crypto.randomUUID();
  private readonly dialog = h('dialog', { class: 'voice-mode-dialog', 'aria-labelledby': 'voice-mode-title', 'aria-describedby': 'voice-mode-status' });
  private readonly shell = h('div', { class: 'voice-mode-shell', 'data-state': 'connecting' });
  private readonly status = h('p', { id: 'voice-mode-status', class: 'voice-mode-status', role: 'status' }, m.live_poc_connecting());
  private readonly error = h('p', { class: 'voice-mode-error', role: 'alert' });
  private readonly transcript = h('div', { class: 'voice-mode-transcript', 'aria-live': 'polite', 'aria-label': m.live_poc_transcript_label() });
  private readonly mute = h('button', { type: 'button', class: 'voice-mode-mute', 'data-voice-mute': '', disabled: true, 'aria-pressed': 'false', 'aria-label': m.live_poc_mute() }, icon('bx-microphone'));
  private readonly playback = h('button', { type: 'button', class: 'voice-mode-retry', hidden: true }, m.live_poc_play());
  private readonly bars = Array.from({ length: 256 }, () => h('span', {}));
  private readonly waveform = h('div', { class: 'voice-mode-waveform', 'aria-hidden': 'true' }, ...this.bars);
  private transcriptRows: Array<{ role: string; text: string; el: HTMLElement; body: HTMLElement; typing: ReplyTyping }> = [];
  private readonly audio = new Audio();
  private readonly meters: Partial<Record<'input' | 'output', { analyser: AnalyserNode; node: MediaStreamAudioSourceNode; data: Uint8Array<ArrayBuffer>; spectrum: Uint8Array<ArrayBuffer> }>> = {};
  private peer?: RTCPeerConnection;
  private stream?: MediaStream;
  private channel?: RTCDataChannel;
  private context?: AudioContext;
  private outputGain?: GainNode;
  private processor?: ScriptProcessorNode;
  private readonly activeSources = new Set<AudioBufferSourceNode>();
  private readonly micChunks: string[] = [];
  private nextPlayTime = 0;
  private bridgedOutput = false;
  private audioPolling?: ReturnType<typeof setTimeout>;
  private frame = 0;
  private polling?: ReturnType<typeof setTimeout>;
  private deadline?: ReturnType<typeof setTimeout>;
  private closed = false;
  private ended = false;
  private requested = false;
  private muted = false;
  private conversationId?: string;
  private readonly focus = document.activeElement as HTMLElement | null;
  private readonly unload = () => this.close();
  private readonly path: string;
  constructor(private readonly options: Options) {
    this.conversationId = options.conversationId;
    this.path = options.intakeId ? `/api/project-intakes/${encodeURIComponent(options.intakeId)}/live-voice` : `/api/projects/${encodeURIComponent(options.projectId!)}/live-voice`;
    const agent = options.agent;
    const end = h('button', { type: 'button', class: 'voice-mode-end-call', 'data-voice-end-call': '' }, icon('bxs-phone'), m.live_poc_end());
    end.addEventListener('click', () => this.close());
    this.mute.addEventListener('click', () => {
      this.muted = !this.muted;
      for (const track of this.stream?.getAudioTracks() ?? []) track.enabled = !this.muted;
      this.mute.setAttribute('aria-pressed', String(this.muted));
      this.mute.setAttribute('aria-label', this.muted ? m.live_poc_unmute() : m.live_poc_mute());
      this.mute.classList.toggle('is-muted', this.muted);
      this.mute.replaceChildren(icon(this.muted ? 'bx-microphone-off' : 'bx-microphone'));
      this.status.textContent = this.muted ? m.live_poc_muted() : '';
    });
    this.playback.addEventListener('click', () => { void this.audio.play().then(() => { this.playback.hidden = true; }).catch(() => {}); });
    this.dialog.addEventListener('cancel', event => { event.preventDefault(); this.close(); });
    this.dialog.addEventListener('close', () => this.close());
    this.audio.autoplay = true;
    const isCortex = agent.id === 'cortex';
    const portrait = agent.avatarUrl ? h('img', { class: 'voice-mode-avatar', src: agent.avatarUrl, alt: '' }) : h('span', { class: 'voice-mode-initial' }, initial(agent.name));
    this.shell.append(
      h('div', { class: 'voice-mode-ambient', 'aria-hidden': 'true' }, h('span', { class: 'voice-mode-glow voice-mode-glow-one' }), h('span', { class: 'voice-mode-glow voice-mode-glow-two' })),
      h('header', { class: 'voice-mode-header' }, h('div', { class: 'voice-mode-brand' }, h('span', { class: 'voice-mode-brand-mark', 'aria-hidden': 'true' }, icon('bx-pulse')),
        h('div', {}, h('p', { class: 'voice-mode-eyebrow' }, m.live_poc_engine()), h('h2', { id: 'voice-mode-title' }, m.live_poc_title())))),
      h('main', { class: 'voice-mode-stage' },
        h('div', { class: 'voice-mode-identity' }, h('div', { class: `voice-mode-orb${isCortex ? ' voice-mode-orb--cortex' : ''}`, 'aria-hidden': 'true' },
          h('span', { class: 'voice-mode-orb-ring voice-mode-orb-ring-one' }), h('span', { class: 'voice-mode-orb-ring voice-mode-orb-ring-two' }), isCortex ? h('div', { class: 'voice-mode-cortex' }, gooeyFilter('voice-cortex-gooey'), cortexEntity()) : h('span', { class: 'voice-mode-avatar-frame' }, portrait)),
          h('p', { class: 'voice-mode-speaker' }, agent.name), h('p', { class: 'voice-mode-role' }, agent.role)),
        this.status, this.error, this.playback, this.transcript, this.waveform),
      h('footer', { class: 'voice-mode-controls' }, h('div', { class: 'voice-mode-actions' }, this.mute, end),
        h('p', { class: 'voice-mode-hint' }, m.live_poc_hint())));
    this.dialog.append(this.shell);
  }
  async open(): Promise<void> {
    document.body.append(this.dialog); this.dialog.showModal();
    window.addEventListener('pagehide', this.unload);
    this.status.textContent = m.live_poc_microphone_opening();
    this.deadline = setTimeout(() => this.fail(this.stream ? m.live_poc_error() : m.live_poc_microphone_timeout()), 45000);
    try {
      // Requested only after an explicit voice entry or microphone action; no capture at page load.
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true }, video: false });
      if (this.ended) { stream.getTracks().forEach(t => t.stop()); return; }
      this.stream = stream;
      this.status.textContent = m.live_poc_connecting();
      const peer = this.peer = new RTCPeerConnection();
      for (const track of stream.getAudioTracks()) { track.enabled = false; track.onended = () => { if (!this.ended) this.fail(); }; peer.addTrack(track, stream); }
      this.animate(stream, 'input');
      this.channel = peer.createDataChannel('oai-events');
      peer.ontrack = event => {
        if (this.ended) return;
        const remote = new MediaStream([event.track]); this.audio.srcObject = remote;
        void this.audio.play().catch(() => { if (!this.ended) this.playback.hidden = false; });
        this.animate(remote);
      };
      peer.onconnectionstatechange = () => {
        if (this.ended) return;
        if (peer.connectionState === 'connected') {
          clearTimeout(this.deadline);
          this.shell.dataset.state = 'listening'; this.status.textContent = this.muted ? m.live_poc_muted() : '';
          this.mute.disabled = false;
          for (const track of stream.getAudioTracks()) track.enabled = !this.muted;
        } else if (['failed', 'disconnected', 'closed'].includes(peer.connectionState)) this.fail();
      };
      const offer = await peer.createOffer();
      if (this.ended) return;
      await peer.setLocalDescription(offer);
      if (this.ended) return;
      this.requested = true;
      const agent = this.options.agent;
      const gender = GALLERY.find(portrait => portrait.url === agent.avatarUrl)?.gender;
      const voice = agent.persona?.liveVoice ?? (gender === 'm' ? 'cove' : gender === 'w' ? 'juniper' : undefined);
      const result = await this.options.client.request<{ sdp: string; provider?: 'codex' | 'antigravity'; audioMode?: 'bridged' | 'direct' }>('POST', this.path, { id: this.id, agentId: this.options.agent.id, sdp: offer.sdp, ...(this.conversationId ? { conversationId: this.conversationId } : {}), ...(this.options.autonomy ? { autonomy: this.options.autonomy } : {}), ...(this.options.workMode === 'quick' ? { workMode: 'quick' } : {}), ...(this.options.prompt ? { prompt: this.options.prompt } : {}), ...(voice ? { voice } : {}) });
      if (this.ended) { this.stopServer(); return; }
      if (result.provider === 'antigravity') {
        this.channel?.close(); this.peer?.close(); this.channel = undefined; this.peer = undefined;
        clearTimeout(this.deadline);
        this.shell.dataset.state = 'listening'; this.status.textContent = this.muted ? m.live_poc_muted() : '';
        this.mute.disabled = false;
        for (const track of stream.getAudioTracks()) track.enabled = !this.muted;
        this.startBridgedAudio(result.audioMode ?? 'bridged');
      } else {
        await peer.setRemoteDescription({ type: 'answer', sdp: result.sdp });
      }
      if (!this.ended) void this.poll();
    } catch (error) {
      if (!this.ended) this.fail(error instanceof ApiError ? error.message : undefined);
    }
  }
  private startBridgedAudio(audioMode: 'bridged' | 'direct'): void {
    try {
      const context = this.context ??= new AudioContext();
      this.meters.output?.node.disconnect();
      this.meters.output?.analyser.disconnect();
      const analyser = context.createAnalyser(); analyser.fftSize = 256; analyser.smoothingTimeConstant = .65;
      const gain = context.createGain?.();
      gain?.connect(analyser);
      gain?.connect(context.destination);
      this.outputGain = gain;
      this.meters.output = {
        analyser,
        node: (gain ?? { disconnect() {} }) as unknown as MediaStreamAudioSourceNode,
        data: new Uint8Array(analyser.fftSize),
        spectrum: new Uint8Array(analyser.frequencyBinCount),
      };
      this.bridgedOutput = true;
      if (audioMode === 'bridged' && context.createScriptProcessor && this.meters.input) {
        const processor = this.processor = context.createScriptProcessor(4096, 1, 1);
        const silent = context.createGain?.();
        if (silent) { silent.gain.value = 0; processor.connect(silent); silent.connect(context.destination); }
        this.meters.input.node.connect(processor);
        const inRate = context.sampleRate || 48000;
        processor.onaudioprocess = (ev: AudioProcessingEvent) => {
          if (this.ended || this.muted) return;
          const input = ev.inputBuffer.getChannelData(0);
          const ratio = inRate / 16000;
          const outLen = Math.max(1, Math.floor(input.length / ratio));
          const pcm = new Int16Array(outLen);
          for (let i = 0; i < outLen; i++) {
            const s = Math.max(-1, Math.min(1, input[Math.min(input.length - 1, Math.floor(i * ratio))] ?? 0));
            pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
          }
          const bytes = new Uint8Array(pcm.buffer);
          let binary = '';
          for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
          if (this.micChunks.length >= 24) this.micChunks.shift();
          this.micChunks.push(binary);
        };
      }
      void this.pollAudio();
    } catch { /* Fallback to transcript-only if WebAudio initialization fails. */ }
  }
  private async pollAudio(): Promise<void> {
    if (this.ended) return;
    try {
      const combined = this.micChunks.splice(0, this.micChunks.length).join('');
      const audio = combined ? btoa(combined) : undefined;
      const res = await this.options.client.request<{ state: Snapshot['state']; chunks: string[]; clear: boolean }>(
        'POST',
        `${this.path}/${this.id}/audio`,
        { ...(audio ? { audio } : {}), muted: this.muted },
      );
      if (this.ended) return;
      if (res.clear) {
        for (const src of this.activeSources) { try { src.stop(); } catch { /* Already ended. */ } }
        this.activeSources.clear();
        this.nextPlayTime = 0;
      }
      const context = this.context;
      if (context && res.chunks.length > 0) {
        for (const chunk of res.chunks) {
          const binary = atob(chunk);
          const sampleCount = Math.floor(binary.length / 2);
          if (sampleCount <= 0) continue;
          const bytes = new Uint8Array(sampleCount * 2);
          for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
          const int16 = new Int16Array(bytes.buffer);
          const buffer = context.createBuffer(1, sampleCount, 24000);
          const channel = buffer.getChannelData(0);
          for (let i = 0; i < sampleCount; i++) channel[i] = int16[i]! / 32768;
          const source = context.createBufferSource();
          source.buffer = buffer;
          source.connect(this.outputGain ?? context.destination);
          this.activeSources.add(source);
          source.onended = () => { this.activeSources.delete(source); };
          const startAt = Math.max(context.currentTime ?? 0, this.nextPlayTime);
          source.start(startAt);
          this.nextPlayTime = startAt + buffer.duration;
        }
      }
      if (res.state === 'failed') { this.fail(); return; }
      if (res.state === 'closed') { this.release(); this.status.textContent = m.live_poc_ended(); return; }
      this.audioPolling = setTimeout(() => { void this.pollAudio(); }, 60);
    } catch {
      if (!this.ended) this.audioPolling = setTimeout(() => { void this.pollAudio(); }, 250);
    }
  }
  private async poll(): Promise<void> {
    try {
      const snapshot = await this.options.client.request<Snapshot>('GET', `${this.path}/${this.id}`);
      if (this.ended) return;
      this.adoptConversation(snapshot);
      if (snapshot.error) this.error.textContent = snapshot.error;
      if (snapshot.state === 'failed') { this.fail(); return; }
      if (snapshot.state === 'closed') { this.release(); this.status.textContent = m.live_poc_ended(); return; }
      // Final transcripts only, bounded by the server; text nodes prevent model-generated markup.
      const tail = snapshot.transcripts.slice(-2);
      const signature = JSON.stringify(tail);
      if (this.transcript.dataset.signature !== signature) {
        this.transcript.dataset.signature = signature;
        this.renderTranscripts(tail);
      }
      this.polling = setTimeout(() => { void this.poll(); }, 1000);
    } catch { if (!this.ended) this.fail(); }
  }
  private adoptConversation(snapshot: Snapshot): void {
    if (snapshot.conversationId && snapshot.conversationId !== this.conversationId) {
      this.conversationId = snapshot.conversationId; this.options.onConversation?.(snapshot.conversationId);
    }
  }
  private renderTranscripts(tail: Snapshot['transcripts']): void {
    const unused = new Set(this.transcriptRows);
    this.transcriptRows = tail.map(t => {
      const retained = [...unused].find(row => row.role === t.role && row.text === t.text);
      if (retained) { unused.delete(retained); return retained; }
      const body = h('span', { class: 'voice-mode-transcript-text' }, t.text);
      const el = h('p', {}, h('strong', {}, t.role === 'user' ? m.live_poc_user() : this.options.agent.name), ' ', body);
      const typing = new ReplyTyping({
        onDone: () => { body.textContent = t.text; el.setAttribute('aria-busy', 'false'); },
        follow: apply => {
          const atBottom = this.transcript.scrollHeight - this.transcript.scrollTop - this.transcript.clientHeight < 24;
          apply(); if (atBottom) this.transcript.scrollTop = this.transcript.scrollHeight;
        },
      });
      if (ReplyTyping.enabled() && t.text) {
        el.setAttribute('aria-busy', 'true'); typing.add('transcript'); typing.attach('transcript', body);
      }
      return { ...t, el, body, typing };
    });
    for (const row of unused) row.typing.clear();
    this.transcript.replaceChildren(...this.transcriptRows.map(row => row.el));
  }
  private animate(stream: MediaStream, side: 'input' | 'output' = 'output'): void {
    try {
      const context = this.context ??= new AudioContext();
      this.meters[side]?.node.disconnect();
      this.meters[side]?.analyser.disconnect();
      const analyser = context.createAnalyser(); analyser.fftSize = 256; analyser.smoothingTimeConstant = .65;
      const node = context.createMediaStreamSource(stream);
      node.connect(analyser); // Passive measurement only: never route the microphone to speakers.
      this.meters[side] = { analyser, node, data: new Uint8Array(analyser.fftSize), spectrum: new Uint8Array(analyser.frequencyBinCount) };
      if (this.frame) return;
      let previousTime = 0; let orbLevel = 0;
      const heights = new Float32Array(this.bars.length / 2).fill(2);
      const draw = (time = 0) => {
        const elapsed = Math.min(50, Math.max(0, time - previousTime)); previousTime = time;
        const smooth = (current: number, target: number, attack: number, release: number) =>
          current + (target - current) * (1 - Math.exp(-elapsed / (target > current ? attack : release)));
        if (this.ended) return;
        const levels = { input: 0, output: 0 };
        for (const channel of ['input', 'output'] as const) {
          const meter = this.meters[channel];
          const enabled = channel === 'input'
            ? !this.muted && this.stream?.getAudioTracks().some(track => track.enabled)
            : this.bridgedOutput || (!this.audio.paused && !this.audio.muted && this.audio.volume > 0);
          if (!meter || !enabled) continue;
          meter.analyser.getByteTimeDomainData(meter.data);
          meter.analyser.getByteFrequencyData(meter.spectrum);
          levels[channel] = Math.sqrt(meter.data.reduce((sum, v) => sum + ((v - 128) / 128) ** 2, 0) / meter.data.length);
        }
        // Give a speaking user priority when interrupting the agent. Silence is a flat baseline.
        const source = levels.input > .015 ? 'input' : levels.output > .008 ? 'output' : 'none';
        const spectrum = source === 'none' ? undefined : this.meters[source]?.spectrum;
        const targetLevel = source === 'none' ? 0 : Math.min(1, levels[source] * 3);
        orbLevel = smooth(orbLevel, targetLevel, 240, 600);
        // Keep the last speaker's colour through the gentle release, avoiding flashes at syllable gaps.
        if (source !== 'none' || orbLevel < .005) this.shell.dataset.voiceSource = source;
        this.shell.style.setProperty('--voice-level', String(orbLevel));
        // ContentTrail's frequency spectrum, mirrored from low frequencies in the centre outward.
        // Follow syllables promptly, with a softer release and the full 72px waveform height.
        for (let i = 0; i < heights.length; i++) {
          const target = 2 + ((spectrum?.[i] ?? 0) / 255) * 70;
          const height = heights[i] = smooth(heights[i]!, target, 45, 180);
          this.bars[heights.length - 1 - i]!.style.height = `${height}px`;
          this.bars[heights.length + i]!.style.height = `${height}px`;
        }
        this.frame = requestAnimationFrame(draw);
      };
      void context.resume().catch(() => {}); this.frame = requestAnimationFrame(time => { previousTime = time; draw(time); });
    } catch { /* The audio connection does not depend on the visualizer. */ }
  }
  private fail(message: string = m.live_poc_error()): void { this.release(); this.shell.dataset.state = 'error'; this.status.textContent = ''; this.error.textContent = message; }
  private stopServer(): void {
    if (this.requested) void this.options.client.request<Snapshot>('DELETE', `${this.path}/${this.id}`).then(snapshot => this.adoptConversation(snapshot)).catch(() => {});
  }
  private release(): void {
    if (this.ended) return;
    this.ended = true;
    this.stream?.getTracks().forEach(t => t.stop()); // Stop recording before any network wait.
    this.processor?.disconnect(); this.processor = undefined;
    for (const src of this.activeSources) { try { src.stop(); } catch { /* Already ended. */ } }
    this.activeSources.clear(); this.micChunks.length = 0; this.bridgedOutput = false;
    this.channel?.close(); this.peer?.close(); this.audio.pause(); this.audio.srcObject = null;
    cancelAnimationFrame(this.frame);
    for (const row of this.transcriptRows) { row.typing.clear(); row.body.textContent = row.text; row.el.setAttribute('aria-busy', 'false'); }
    for (const meter of Object.values(this.meters)) { meter.node.disconnect(); meter.analyser.disconnect(); }
    this.shell.dataset.voiceSource = 'none'; this.shell.style.setProperty('--voice-level', '0');
    for (const bar of this.bars) bar.style.height = '2px';
    void this.context?.close().catch(() => {});
    clearTimeout(this.polling); clearTimeout(this.audioPolling); clearTimeout(this.deadline); this.mute.disabled = true;
    this.playback.hidden = true; this.stopServer();
  }
  close(): void {
    if (this.closed) return;
    this.closed = true; this.release(); window.removeEventListener('pagehide', this.unload);
    this.dialog.close(); this.dialog.remove(); this.focus?.focus(); this.options.onClose();
  }
}
