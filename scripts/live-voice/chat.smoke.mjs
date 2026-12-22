/** Opt-in live integration test: actual dialog + actual CLI, synthetic speech only. */
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { createServer } from 'vite';
import { _electron } from 'playwright-core';
import { LiveVoiceChat } from '../../packages/server/src/liveVoiceChat.ts';
import { makeRuntime, makeRepo, scratchDir } from '../../packages/server/test/helpers.ts';
import { writeFileSync } from 'node:fs';
import { LiveVoice } from '../../packages/server/src/liveVoice.ts';

if (process.env.ORQESTRIA_LIVE_POC !== '1') throw new Error('opt_in_required');
const scratch = await mkdtemp(join(tmpdir(), 'orqestria-live-ui-'));
const require = createRequire(import.meta.url);
const requestedVoice = process.env.ORQESTRIA_TEST_VOICE;
if (requestedVoice && !['juniper', 'cove'].includes(requestedVoice)) throw new Error('unsupported_test_voice');
const service = new LiveVoice({ enabled: true });
const runtimeDir = scratchDir();
const runtime = makeRuntime(runtimeDir, {}, { backend: undefined, foundationProtocol: 'script', roadmapProtocol: 'script' });
const repo = await makeRepo(runtimeDir);
const marker = 'violet lantern seventy three';
writeFileSync(join(repo, 'VOICE_PROOF.txt'), marker);
const project = await runtime.projects.register({ repoPath: repo, name: 'Voice integration proof' }, 'voice-test');
const agent = runtime.agents.create({ name: 'Mira', role: 'Developer', provider: 'claude-code' }, 'voice-test');
const bridge = new LiveVoiceChat(runtime, { projectId: project.id, agentId: agent.id, actor: 'voice-test', autonomy: 'approval' });
const server = await createServer({ configFile: false, root: resolve('packages/ui'), server: { host: '127.0.0.1', port: 0 }, logLevel: 'error',
  plugins: [{ name: 'voice-test-page', configureServer(server) {
    server.middlewares.use('/voice-test', (_req, res) => { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><html><head><meta charset="utf-8"><style>body{font-family:Arial,sans-serif}</style></head><body></body></html>'); });
  }}] });
await server.listen();
const url = `http://127.0.0.1:${server.httpServer.address().port}/voice-test`;
const host = join(scratch, 'host.cjs');
await writeFile(host, `const { app, BrowserWindow, session } = require('electron');
app.whenReady().then(async () => { session.defaultSession.setPermissionRequestHandler((_w,_p,cb)=>cb(false));
const win = new BrowserWindow({show:false,width:1200,height:850,webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true,backgroundThrottling:false}}); win.webContents.setAudioMuted(true); await win.loadURL(${JSON.stringify(url)}); }); app.on('window-all-closed',()=>app.quit());`);
execFileSync('/usr/bin/say', ['-v', 'Daniel', '-o', join(scratch, 'input.aiff'), 'Read the file VOICE_PROOF dot txt in this project, and tell me the exact phrase inside.']);
execFileSync('/usr/bin/afconvert', ['-f', 'WAVE', '-d', 'LEI16@24000', join(scratch, 'input.aiff'), join(scratch, 'input.wav')]);
const wav = (await readFile(join(scratch, 'input.wav'))).toString('base64');
const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
let app;
try {
  app = await _electron.launch({ executablePath: require('electron'), args: [host, `--user-data-dir=${join(scratch, 'profile')}`, '--autoplay-policy=no-user-gesture-required'], env, timeout: 15000 });
  const page = await app.firstWindow();
  await page.waitForURL(url);
  await page.waitForLoadState('domcontentloaded');
  let sessionId;
  await page.exposeFunction('voiceRequest', (method, _path, body) => {
    if (method === 'POST') { sessionId = body.id; return service.start({ ...body, projectId: 'synthetic-project', chat: bridge, locale: 'en', agent: { id: 'claude-agent', name: 'Mira', role: 'Developer', persona: { toneOfVoice: 'Concise', ...(requestedVoice ? { liveVoice: requestedVoice } : {}) } } }); }
    if (method === 'GET') return service.read('synthetic-project', sessionId);
    service.stop('synthetic-project', sessionId); return { ok: true };
  });
  await page.evaluate(async ({ wav, icons, requestedVoice }) => {
    const context = window.syntheticContext = new AudioContext(); await context.resume();
    const buffer = await context.decodeAudioData(Uint8Array.from(atob(wav), c => c.charCodeAt(0)).buffer);
    const source = window.syntheticSource = context.createBufferSource(); source.buffer = buffer;
    const destination = context.createMediaStreamDestination(); source.connect(destination);
    window.syntheticTrack = destination.stream.getAudioTracks()[0];
    navigator.mediaDevices.getUserMedia = async () => destination.stream;
    await import(icons);
    const { LiveVoiceDialog } = await import('/app/liveVoice.ts');
    window.voiceDialog = new LiveVoiceDialog({ client: {request: window.voiceRequest}, projectId: 'synthetic-project', agent: {id:'claude-agent',name:'Mira',role:'Developer',avatarUrl:null,persona:{liveVoice:requestedVoice}}, onClose(){} });
    // Record decoded audio evidence while preserving the product audio path.
    const originalAnimate = window.voiceDialog.animate.bind(window.voiceDialog);
    window.voiceDialog.animate = (stream, side = 'output') => {
      if (side === 'input') { originalAnimate(stream, side); return; }
      const analyser = context.createAnalyser(); context.createMediaStreamSource(stream).connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      const monitor = () => { analyser.getFloatTimeDomainData(samples); window.voicePeak = Math.max(window.voicePeak ?? 0, ...samples.map(Math.abs)); if (!window.voiceDialog.ended) requestAnimationFrame(monitor); }; monitor();
      originalAnimate(stream, side);
    };
    await window.voiceDialog.open();
    // Electron's output is muted at the host; the media element still follows real playback.
  }, { wav, requestedVoice, icons: `/@fs${resolve('node_modules/boxicons/css/boxicons.min.css')}` });
  await page.waitForFunction(() => document.querySelector('.voice-mode-shell')?.dataset.state === 'listening', null, { timeout: 45000 });
  await page.evaluate(() => window.syntheticSource.start());
  await page.waitForFunction(() => document.querySelector('.voice-mode-shell')?.dataset.voiceSource === 'input');
  await page.screenshot({ path: join(scratch, 'waveform-input.png') });
  await page.waitForFunction(() => document.querySelector('.voice-mode-shell')?.dataset.voiceSource === 'output', null, { timeout: 45000 }).catch(async error => { console.log(JSON.stringify({ state: service.read('synthetic-project', sessionId), peak: await page.evaluate(() => window.voicePeak ?? 0) })); throw error; });
  await page.screenshot({ path: join(scratch, 'waveform-output.png') });
  await page.waitForFunction(() => /violet lantern seventy.?three/i.test(document.querySelector('.voice-mode-transcript p:last-child')?.textContent ?? ''), null, { timeout: 180000 });
  const snapshot = service.read('synthetic-project', sessionId);
  const answer = snapshot.transcripts.filter(t => t.role === 'assistant').map(t => t.text).join(' ');
  const evidence = await page.evaluate(async () => {
    const stats = { sent: 0, received: 0, energy: 0, peak: window.voicePeak ?? 0 };
    for (const v of (await window.voiceDialog.peer.getStats()).values()) {
      if (v.type === 'outbound-rtp' && v.kind === 'audio') stats.sent += v.packetsSent ?? 0;
      if (v.type === 'inbound-rtp' && v.kind === 'audio') { stats.received += v.totalSamplesReceived ?? 0; stats.energy += v.totalAudioEnergy ?? 0; }
    }
    return { ...stats, transcript: document.querySelector('.voice-mode-transcript').textContent };
  });
  console.log(JSON.stringify({ evidence, answer, saved: runtime.chat.messages(bridge.conversationId).map(m => ({ role: m.role, status: m.status, content: m.content })), runtimeDir }));
  if (!(evidence.sent > 0 && evidence.received > 0 && (evidence.energy > 0 || evidence.peak > .0001) && /violet lantern seventy.?three/i.test(answer))) throw new Error('audio_or_identity_unverified');
  await page.screenshot({ path: join(scratch, 'live-voice.png') });
  await page.locator('[data-voice-mute]').click();
  if (await page.evaluate(() => window.syntheticTrack.enabled)) throw new Error('mute_failed');
  await page.locator('[data-voice-end-call]').click();
  if (await page.evaluate(() => window.syntheticTrack.readyState !== 'ended')) throw new Error('track_not_stopped');
  console.log(JSON.stringify({ status: 'passed', synthetic: true, requestedVoice, ...evidence, screenshot: join(scratch, 'live-voice.png'), waveforms: [join(scratch,'waveform-input.png'),join(scratch,'waveform-output.png')], microphoneStopped: true }));
} finally { service.close(); await runtime.chat.idle(); runtime.close(); await app?.close(); await server.close(); }
