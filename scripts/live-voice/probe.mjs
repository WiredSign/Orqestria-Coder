/** Isolated diagnostic, never imported by the product. Output is machine-readable evidence only. */
import { spawn, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

export const probeAllowed = (env) => env.ORQESTRIA_LIVE_POC === '1';
export function safeEnvironment(env) {
  const copy = { ...env };
  for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL', 'ELECTRON_RUN_AS_NODE']) delete copy[key];
  return copy;
}
export function classifyRealtime(events) {
  const failures = events.filter(e => e.method === 'thread/realtime/error');
  if (failures.some(e => /requires API key auth/i.test(e.params?.message ?? ''))) return 'api_key_required';
  if (failures.some(e => /\b(401|403)\b|forbidden|unauthorized/i.test(e.params?.message ?? ''))) return 'access_denied';
  return failures.length ? 'failed' : 'unverified';
}

export function hasAudioEvidence(stats) { return stats.sent > 0 && stats.received > 0 && (stats.energy > 0 || stats.decodedPeak > 0.0001); }

export async function runProbe(transport = 'websocket', speech = false, microphone = false) {
  if (!probeAllowed(process.env)) return { status: 'disabled' };
  if (((speech || microphone) && transport !== 'webrtc') || (speech && microphone) || !['websocket', 'webrtc'].includes(transport)) return { status: 'invalid_transport' };
  if (microphone && !process.stdin.isTTY) return {status:'microphone_terminal_required'};
  const terminal = microphone ? await (await import('./microphone.mjs')).openTerminal() : null;
  if (microphone && !terminal) return {status:'cancelled'};
  const cwd = await mkdtemp(join(tmpdir(), 'orqestria-live-'));
  const env = safeEnvironment(process.env);
  const p = spawn('codex', ['app-server', '--listen', 'stdio://', '--enable', 'realtime_conversation',
    '-c', 'analytics.enabled=false', '-c', 'model_provider="openai"'], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  const events = [];
  const report = { transport, status: 'unverified', initialize: false, accountType: null, planType: null,
    startAccepted: false, sdpReceived: false, peerConnected: false, dataChannelOpen: false,
    microphoneOpened: false, audioVerified: false, stopAcknowledged: false };
  let sequence = 0, electronApp, page, threadId;
  let stderrBytes = 0;
  p.stderr.on('data', b => { stderrBytes += b.length; }); // Never print provider diagnostics or credentials.
  const rejectPending = () => {
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(new Error('process_closed')); }
    pending.clear();
  };
  p.on('error', rejectPending);
  p.on('exit', rejectPending);
  const lines = createInterface({ input: p.stdout });
  const send = value => { if (!p.stdin.destroyed) p.stdin.write(`${JSON.stringify(value)}\n`); };
  p.stdin.on('error', rejectPending);
  lines.on('line', line => {
    let value;
    try { value = JSON.parse(line); } catch { return; }
    const entry = pending.get(value.id);
    if (entry && !value.method) {
      clearTimeout(entry.timer); pending.delete(value.id);
      if (value.error) entry.reject(new Error(`rpc_${value.error.code}`)); else entry.resolve(value.result);
    } else if (value.id !== undefined && value.method) {
      // This diagnostic never authorizes a tool, refresh, approval or user-input request.
      send({ id: value.id, error: { code: -32601, message: 'unsupported' } });
    } else if (value.method?.startsWith('thread/realtime/')) {
      events.push(value);
      if (terminal && value.method === 'thread/realtime/transcript/done' && value.params?.threadId === threadId) terminal.transcript(value.params);
    }
  });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('rpc_timeout')); }, 15000);
    pending.set(id, { resolve, reject, timer }); send({ id, method, params });
  });
  try {
    await rpc('initialize', { clientInfo: { name: 'orqestria_live_probe', version: '0.1.0' }, capabilities: { experimentalApi: true, requestAttestation: false } });
    report.initialize = true; send({ method: 'initialized' });
    const { account } = await rpc('account/read', { refreshToken: false });
    report.accountType = account?.type ?? null; report.planType = account?.planType ?? null;
    if (account?.type !== 'chatgpt') { report.status = 'chatgpt_auth_required'; return report; }
    const { config } = await rpc('config/read', { includeLayers: false });
    // Refuse custom billing/routing; disable configured MCP servers on the isolated thread.
    if (!config || config.model_providers?.openai || config.experimental_realtime_ws_base_url ||
        config.experimental_realtime_webrtc_call_base_url) {
      report.status = 'custom_configuration_blocked'; return report;
    }
    const start = await rpc('thread/start', { cwd, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never',
      baseInstructions: 'Connection diagnostic only. Do not execute tools or start work.',
      config: { 'features.apps': false, 'features.memories': false, 'features.multi_agent': false, 'features.shell_tool': false,
        ...Object.fromEntries(Object.keys(config.mcp_servers ?? {}).map(name => [`mcp_servers.${name}.enabled`, false])) } });
    threadId = start.thread.id;
    let connection = { type: 'websocket' };
    if (transport === 'webrtc') {
      let wav = null;
      if (speech) {
        execFileSync('/usr/bin/say', ['-v', 'Daniel', '-o', join(cwd, 'input.aiff'), 'Please say the words connection verified.'], { timeout: 15000 });
        execFileSync('/usr/bin/afconvert', ['-f', 'WAVE', '-d', 'LEI16@24000', join(cwd, 'input.aiff'), join(cwd, 'input.wav')], { timeout: 15000 });
        wav = (await readFile(join(cwd, 'input.wav'))).toString('base64');
      }
      const { _electron } = await import('playwright-core');
      const require = createRequire(import.meta.url);
      electronApp = await _electron.launch({ executablePath: require('electron'),
        args: ['--autoplay-policy=no-user-gesture-required', fileURLToPath(new URL('./rtc-host.cjs', import.meta.url)), `--user-data-dir=${join(cwd, 'electron')}`, ...(microphone ? ['--microphone'] : [])], env, timeout: 15000 });
      page = await electronApp.firstWindow();
      const sdp = await page.evaluate(async ({wav,microphone}) => {
        window.peer = new RTCPeerConnection();
        if (wav) {
          window.audioContext = new AudioContext();
          await window.audioContext.resume();
          const buffer = await window.audioContext.decodeAudioData(Uint8Array.from(atob(wav), c => c.charCodeAt(0)).buffer);
          window.speechSource = window.audioContext.createBufferSource();
          window.speechSource.buffer = buffer;
          const destination = window.audioContext.createMediaStreamDestination();
          window.speechSource.connect(destination);
          window.peer.addTrack(destination.stream.getAudioTracks()[0], destination.stream);
        } else if (microphone) {
          window.microphoneStream = await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true},video:false});
          for (const track of window.microphoneStream.getAudioTracks()) {
            track.enabled = false;
            window.peer.addTrack(track, window.microphoneStream);
          }
        } else window.peer.addTransceiver('audio', { direction: 'sendrecv' });
        window.remoteAudio = new Audio();
        window.remoteAudio.autoplay = true;
        window.remoteAudio.muted = !microphone;
        window.peer.ontrack = event => {
          const stream = new MediaStream([event.track]);
          window.remoteAudio.srcObject = stream;
          if (window.audioContext) {
            window.analyser = window.audioContext.createAnalyser();
            const silent = window.audioContext.createGain(); silent.gain.value = 0;
            window.audioContext.createMediaStreamSource(stream).connect(window.analyser);
            window.analyser.connect(silent).connect(window.audioContext.destination);
          }
        };
        window.voiceEventTypes = new Set();
        window.verifiedPhrase = false;
        window.channel = window.peer.createDataChannel('oai-events');
        window.channel.onmessage = event => { try { const value = JSON.parse(event.data); window.voiceEventTypes.add(value.type);
          if (value.type === 'output_transcript.added' && /connection verified/i.test(JSON.stringify(value))) window.verifiedPhrase = true; } catch {} };
        await window.peer.setLocalDescription(await window.peer.createOffer());
        return window.peer.localDescription.sdp;
      }, {wav,microphone});
      report.microphoneOpened = microphone;
      connection = { type: 'webrtc', sdp };
    }
    const startedAt = performance.now();
    await rpc('thread/realtime/start', { threadId, version: 'v3', outputModality: 'audio', transport: connection,
      clientManagedHandoffs: true, includeStartupContext: false, flushTranscriptTailOnSessionEnd: false });
    report.startAccepted = true;
    const until = Date.now() + 12000;
    while (Date.now() < until) {
      if (classifyRealtime(events) !== 'unverified') break;
      const answer = events.find(e => e.method === 'thread/realtime/sdp');
      if (page && answer && !report.sdpReceived) {
        report.sdpReceived = true;
        await page.evaluate(sdp => window.peer.setRemoteDescription({ type: 'answer', sdp }), answer.params.sdp);
      }
      if (page) {
        const state = await page.evaluate(() => ({ peer: window.peer.connectionState, channel: window.channel.readyState }));
        report.peerConnected = state.peer === 'connected'; report.dataChannelOpen = state.channel === 'open';
        if (report.peerConnected && report.dataChannelOpen) break;
      }
      if (events.some(e => e.method === 'thread/realtime/closed')) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    report.observationMs = Math.round(performance.now() - startedAt);
    report.status = classifyRealtime(events);
    if (report.peerConnected && report.dataChannelOpen && report.status === 'unverified') report.status = 'transport_only_connected';
    if (speech && report.peerConnected && report.dataChannelOpen) {
      const speechAt = performance.now();
      await page.evaluate(() => window.speechSource.start());
      const untilAudio = Date.now() + 20000;
      while (Date.now() < untilAudio) {
        report.audioStats = await page.evaluate(async () => {
          const stats = { sent: 0, received: 0, energy: 0, decodedPeak: 0 };
          if (window.analyser) {
            const samples = new Float32Array(window.analyser.fftSize); window.analyser.getFloatTimeDomainData(samples);
            stats.decodedPeak = Math.max(...samples.map(Math.abs));
          }
          for (const value of (await window.peer.getStats()).values()) {
            if (value.type === 'outbound-rtp' && value.kind === 'audio') stats.sent += value.packetsSent ?? 0;
            if (value.type === 'inbound-rtp' && value.kind === 'audio') { stats.received += value.totalSamplesReceived ?? 0; stats.energy += value.totalAudioEnergy ?? 0; }
          }
          return stats;
        });
        if (hasAudioEvidence(report.audioStats) && !report.audioVerified) {
          report.audioVerified = true;
          report.firstNonSilentReceivedAudioMs = Math.round(performance.now() - speechAt);
        }
        const transcript = completedTranscripts(events, threadId);
        if (report.audioVerified && transcript.user && transcript.assistant &&
            await page.evaluate(() => window.voiceEventTypes.has('turn.done'))) break;
        if (classifyRealtime(events) !== 'unverified') break;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      report.voiceEventTypes = await page.evaluate(() => [...window.voiceEventTypes]);
      const transcripts = completedTranscripts(events, threadId);
      report.syntheticTranscripts = transcripts;
      report.expectedInputPhrase = /connection verified/i.test(transcripts.user);
      report.expectedResponsePhrase = /connection verified/i.test(transcripts.assistant);
      report.finalTranscriptRoles = Object.keys(transcripts).filter(role => transcripts[role].length > 0);
      report.transcriptReceived = events.some(e => /transcript/.test(e.method));
      report.status = speechOutcome(report);
    }
    if (terminal && report.peerConnected && report.dataChannelOpen) {
      await page.evaluate(() => window.microphoneStream.getAudioTracks().forEach(track => {track.enabled = true;}));
      await terminal.converse(page, () => p.exitCode !== null || classifyRealtime(events) !== 'unverified' || events.some(e => e.method === 'thread/realtime/closed'));
      report.transcriptReceived = events.some(e => /transcript/.test(e.method));
      report.status = classifyRealtime(events) === 'unverified' ? 'microphone_session_ended' : classifyRealtime(events);
    }
    report.eventMethods = [...new Set(events.map(e => e.method))];
  } catch (error) {
    // Only fixed diagnostic codes are persisted, never arbitrary upstream messages.
    report.status = /^rpc_-?\d+$|^rpc_timeout$|^process_closed$/.test(error.message) ? error.message : 'probe_failed';
    terminal?.failed(report.status);
  } finally {
    // Stop capture immediately; server finalization may take several seconds.
    if (page) await page.evaluate(() => window.microphoneStream?.getTracks().forEach(track => track.stop())).catch(() => {});
    if (threadId && p.exitCode === null && !p.killed) {
      try { await rpc('thread/realtime/stop', { threadId }); report.stopAcknowledged = true;
        const untilClosed = Date.now() + 3000;
        while (!events.some(e => e.method === 'thread/realtime/closed') && Date.now() < untilClosed) await new Promise(resolve => setTimeout(resolve, 50));
        report.sessionClosed = events.some(e => e.method === 'thread/realtime/closed');
      } catch { /* Report remains false. */ }
    }
    if (page) await page.evaluate(() => { window.speechSource?.disconnect(); window.audioContext?.close(); window.remoteAudio?.pause(); window.channel?.close(); window.peer?.close(); }).catch(() => {});
    if (electronApp) await electronApp.close().catch(() => {});
    lines.close(); rejectPending(); p.stdin.end(); p.kill('SIGTERM');
    if (p.exitCode === null) await new Promise(resolve => {
      const timer = setTimeout(() => { p.kill('SIGKILL'); resolve(); }, 2000);
      p.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    report.providerDiagnosticBytes = stderrBytes;
    terminal?.close();
  }
  return report;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = await runProbe(process.argv[2] ?? 'websocket', process.argv.includes('--synthetic-speech'), process.argv.includes('--microphone'));
  console.log(JSON.stringify(report, null, 2));
  if (!['disabled', 'cancelled', 'transport_only_connected', 'synthetic_speech_verified', 'microphone_session_ended'].includes(report.status)) process.exitCode = 2;
}

export function completedTranscripts(events, threadId) {
  const result = {user:'', assistant:''};
  for (const event of events) {
    const p = event.params;
    if (event.method === 'thread/realtime/transcript/done' && p?.threadId === threadId &&
        (p.role === 'user' || p.role === 'assistant') && typeof p.text === 'string') result[p.role] += p.text;
  }
  return result;
}

export function speechOutcome(report) {
  if (!report.audioVerified) return 'audio_unverified';
  return report.expectedInputPhrase && report.expectedResponsePhrase ? 'synthetic_speech_verified' : 'audio_only_unverified_transcript';
}
