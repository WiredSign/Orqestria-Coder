/** Antigravity CLI (`agy`) live voice transport and `JETSKI-AUDIO/1` (`micwire`) loopback bridge. */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createServer, type Socket } from 'node:net';
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { m } from '@orqestria/i18n';
import { redact } from '@orqestria/providers';
import { DomainError } from './errors.ts';

export type AntigravityVoiceListener = (method: string, params: Record<string, unknown>) => void;

export interface AntigravityAudioPull {
  chunks: string[];
  clear: boolean;
}

export interface AntigravityVoicePeer {
  readonly audioMode: 'bridged' | 'direct';
  pushAudio(pcm16kBase64: string): void;
  pullAudio(): AntigravityAudioPull;
  setMuted(muted: boolean): void;
  sendFeedback(text: string): Promise<void>;
  close(): void;
}

export interface AntigravityVoiceOptions {
  voice?: 'juniper' | 'cove';
  instructions: string;
  history: Array<{ role: 'user' | 'assistant'; text: string }>;
  prompt?: string;
}

export interface JetskiAudioServer {
  readonly port: number;
  readonly hasMicConnection: () => boolean;
  waitForReady(timeoutMs: number): Promise<boolean>;
  pushAudio(pcm16kBase64: string): void;
  pullAudio(): AntigravityAudioPull;
  setMuted(muted: boolean): void;
  close(): void;
}

/** Maps Orqestria's masculine (`cove`) and feminine (`juniper`) voice choices to Antigravity's built-in Gemini voices. */
export function mapAntigravityVoice(voice?: 'juniper' | 'cove'): 'Puck' | 'Aoede' {
  return voice === 'juniper' ? 'Aoede' : 'Puck';
}

const MAX_FRAME_BYTES = 1048576;
const MAX_QUEUED_CHUNKS = 240;

/**
 * Local `JETSKI-AUDIO/1` (`micwire`) loopback server for `ANTIGRAVITY_MIC=127.0.0.1:<port>`.
 * - Microphone connection (`agy` sends no hello line): server streams 16 kHz mono `s16le` PCM to `agy`.
 * - Speaker connection (`agy` sends `JETSKI-AUDIO/1 speaker rate=24000\n`): server replies `\nJETSKI-AUDIO/1 OK\n`
 *   and parses `'A'` (24 kHz mono `s16le` PCM) and `'C'` (barge-in flush) frames.
 */
export async function createJetskiAudioServer(onEvent?: (kind: 'speaking' | 'clear') => void): Promise<JetskiAudioServer> {
  const sockets = new Set<Socket>();
  const micSockets = new Set<Socket>();
  const outputChunks: string[] = [];
  let pendingClear = false;
  let muted = false;
  let lastMicPushAt = 0;
  let readyWaiters: Array<(ok: boolean) => void> = [];

  const markMicConnected = (socket: Socket) => {
    micSockets.add(socket);
    // Immediate 30 ms silence frame so agy's mic reader sees an active stream.
    try { socket.write(Buffer.alloc(960)); } catch { /* Socket may close immediately. */ }
    for (const resolve of readyWaiters.splice(0)) resolve(true);
  };

  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => { sockets.delete(socket); micSockets.delete(socket); });
    socket.on('error', () => { sockets.delete(socket); micSockets.delete(socket); });

    let mode: 'unknown' | 'mic' | 'speaker' = 'unknown';
    let buffer: Buffer = Buffer.alloc(0);

    const parseSpeakerFrames = () => {
      while (buffer.length >= 5) {
        const tag = buffer[0]!;
        const length = buffer.readUInt32LE(1);
        if (length > MAX_FRAME_BYTES) {
          socket.destroy();
          return;
        }
        if (buffer.length < 5 + length) return;
        const payload = buffer.subarray(5, 5 + length);
        buffer = buffer.subarray(5 + length);
        if (tag === 0x43) { // 'C' — clear playback queue on barge-in
          outputChunks.length = 0;
          pendingClear = true;
          onEvent?.('clear');
        } else if (tag === 0x41 && length > 0) { // 'A' — 24 kHz s16le mono PCM
          if (outputChunks.length >= MAX_QUEUED_CHUNKS) outputChunks.shift();
          outputChunks.push(payload.toString('base64'));
          onEvent?.('speaking');
        }
      }
    };

    const helloTimer = setTimeout(() => {
      if (mode === 'unknown' && !socket.destroyed) {
        mode = 'mic';
        markMicConnected(socket);
      }
    }, 120);
    helloTimer.unref();

    socket.on('data', (chunk: Buffer) => {
      if (mode === 'mic') return;
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      if (mode === 'unknown') {
        const newline = buffer.indexOf(0x0a);
        if (newline < 0) {
          if (buffer.length > 256) {
            clearTimeout(helloTimer);
            mode = 'mic';
            markMicConnected(socket);
          }
          return;
        }
        clearTimeout(helloTimer);
        const header = buffer.subarray(0, newline).toString('utf8').trim();
        buffer = buffer.subarray(newline + 1);
        if (header.startsWith('JETSKI-AUDIO/1 speaker')) {
          mode = 'speaker';
          try { socket.write('\nJETSKI-AUDIO/1 OK\n'); } catch { return; }
          parseSpeakerFrames();
        } else {
          mode = 'mic';
          markMicConnected(socket);
        }
        return;
      }
      parseSpeakerFrames();
    });
  });

  // Keep the microphone stream alive with 16 kHz silence when the user is muted or between browser packets.
  const silenceFrame = Buffer.alloc(1600); // 50 ms at 16 kHz s16le mono
  const keepalive = setInterval(() => {
    if (micSockets.size === 0) return;
    if (!muted && Date.now() - lastMicPushAt < 120) return;
    for (const sock of micSockets) {
      if (!sock.destroyed) {
        try { sock.write(silenceFrame); } catch { /* Handled by close/error. */ }
      }
    }
  }, 60);
  keepalive.unref();

  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : 0);
    });
  });

  return {
    port,
    hasMicConnection: () => micSockets.size > 0,
    waitForReady: (timeoutMs: number) => {
      if (micSockets.size > 0) return Promise.resolve(true);
      return new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          readyWaiters = readyWaiters.filter(w => w !== onReady);
          resolve(micSockets.size > 0);
        }, timeoutMs);
        timer.unref();
        const onReady = (ok: boolean) => { clearTimeout(timer); resolve(ok); };
        readyWaiters.push(onReady);
      });
    },
    pushAudio: (pcm16kBase64: string) => {
      if (muted || !pcm16kBase64 || micSockets.size === 0) return;
      let raw: Buffer;
      try { raw = Buffer.from(pcm16kBase64, 'base64'); } catch { return; }
      if (raw.length === 0 || raw.length > 131072) return;
      lastMicPushAt = Date.now();
      for (const sock of micSockets) {
        if (!sock.destroyed) {
          try { sock.write(raw); } catch { /* Handled by close/error. */ }
        }
      }
    },
    pullAudio: () => {
      const chunks = outputChunks.splice(0, outputChunks.length);
      const clear = pendingClear;
      pendingClear = false;
      return { chunks, clear };
    },
    setMuted: (next: boolean) => { muted = next; },
    close: () => {
      clearInterval(keepalive);
      for (const resolve of readyWaiters.splice(0)) resolve(false);
      for (const sock of sockets) sock.destroy();
      sockets.clear();
      micSockets.clear();
      server.close();
    },
  };
}

// keyword-ok: ANSI escape sequences from CLI terminal output
const ANSI_ESCAPE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g;
// keyword-ok: Antigravity CLI first-run onboarding and auth prompts
const ONBOARDING_GATE = /Terms of Service & Data Use|Choose a theme|Sign in with Google|Please sign in/i;
// keyword-ok: Antigravity CLI live voice status bar states
const LIVE_STATUS_BAR = /●\s+Live\s+\d+:\d+\s+·\s+(connecting|listening|speaking|thinking|muted)/i;
// keyword-ok: Antigravity talker_agent_context transcript entries
const TALKER_CONTEXT_BLOCK = /<talker_agent_context>([\s\S]*?)<\/talker_agent_context>/g;
// keyword-ok: Antigravity talker_agent_context timestamped line
const TALKER_LINE = /^\[([^\]]+)\]\s+(user|talker):\s+"((?:[^"\\]|\\.)*)"$/;

function stripAnsi(input: string): string {
  return input.replace(ANSI_ESCAPE, '').replace(/\r/g, '\n');
}

const PYTHON_PTY_HELPER = [
  'import os, pty, select, struct, fcntl, termios, subprocess, sys',
  'master, slave = pty.openpty()',
  'fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 120, 0, 0))',
  'proc = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave, close_fds=True)',
  'os.close(slave)',
  'in_fd = sys.stdin.fileno()',
  'out_fd = sys.stdout.fileno()',
  'try:',
  '  while proc.poll() is None:',
  '    r, _, _ = select.select([master, in_fd], [], [], 0.05)',
  '    if master in r:',
  '      try:',
  '        data = os.read(master, 8192)',
  '        if not data: break',
  '        os.write(out_fd, data)',
  '      except OSError: break',
  '    if in_fd in r:',
  '      try:',
  '        cmd = os.read(in_fd, 4096)',
  '        if not cmd: break',
  '        os.write(master, cmd)',
  '      except OSError: break',
  'finally:',
  '  try: os.close(master)',
  '  except OSError: pass',
  '  if proc.poll() is None: proc.terminate()',
].join('\n');

function spawnPtyProcess(args: string[], cwd: string, env: NodeJS.ProcessEnv): ChildProcessWithoutNullStreams {
  return spawn('python3', ['-u', '-c', PYTHON_PTY_HELPER, 'agy', ...args], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
}

/** Launches the signed-in Antigravity CLI (`agy`) in a hidden PTY and bridges `/voice live` via `JETSKI-AUDIO/1`. */
export async function createAntigravityVoicePeer(
  options: AntigravityVoiceOptions,
  listener: AntigravityVoiceListener,
): Promise<AntigravityVoicePeer> {
  const cwd = await mkdtemp(join(tmpdir(), 'orqestria-agy-voice-'));
  const historyText = options.history.length
    ? `\n\nRecent conversation history:\n${options.history.slice(-12).map(h => `${h.role === 'user' ? 'User' : 'Assistant'}: ${h.text}`).join('\n')}`
    : '';
  await writeFile(join(cwd, 'AGENTS.md'), `${options.instructions}${historyText}\n`, 'utf8');

  const audioServer = await createJetskiAudioServer((kind) => {
    if (kind === 'clear') listener('voice/clear', {});
  });

  const brainDir = join(homedir(), '.gemini', 'antigravity-cli', 'brain');
  const existingBrains = new Set<string>(await readdir(brainDir).catch(() => []));

  const settings = JSON.stringify({
    trustedWorkspaces: [cwd],
    voice: mapAntigravityVoice(options.voice),
    fullDuplex: true,
    volume: 100,
    playbackSpeed: 1,
    permissions: {
      deny: ['read_file(*)', 'write_file(*)', 'edit_file(*)', 'command(*)', 'read_url(*)', 'execute_url(*)'],
    },
  });

  const env: NodeJS.ProcessEnv = { ...process.env, ANTIGRAVITY_MIC: `127.0.0.1:${audioServer.port}`, TERM: 'xterm-256color', COLORTERM: 'truecolor' };
  for (const key of ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'ANTIGRAVITY_API_KEY', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'ELECTRON_RUN_AS_NODE']) {
    delete env[key];
  }

  const child = spawnPtyProcess(['--settings', settings], cwd, env);
  // A write to a helper that already died fails later as an 'error' event (EPIPE); unheard, it ends the runtime.
  // Its death itself is handled by the close/exit listeners below.
  child.stdin.on('error', () => undefined);
  let closed = false;
  let voiceCommandSent = false;
  let liveReady = false;
  let onboardingBlocked = false;
  let ptyWindow = '';
  let agyConvId: string | undefined;
  const seenTalkerEntries = new Set<string>();
  const seenTuiAssistantLines = new Set<string>();

  let readyResolve: (() => void) | undefined;
  let readyReject: ((err: Error) => void) | undefined;

  const terminate = () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try { child.stdin.write('\x15/voice stop\r/quit\r'); } catch { /* Ignore closed pipe. */ }
    child.kill('SIGTERM');
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }, 2000);
    timer.unref();
    child.once('exit', () => clearTimeout(timer));
  };

  const syncTranscriptsFromBrain = async () => {
    if (closed) return;
    if (!agyConvId) {
      const entries = await readdir(brainDir).catch(() => []);
      agyConvId = entries.find(id => !existingBrains.has(id));
    }
    if (!agyConvId) return;
    const transcriptPath = join(brainDir, agyConvId, '.system_generated', 'logs', 'transcript.jsonl');
    const raw = await readFile(transcriptPath, 'utf8').catch(() => '');
    if (!raw) return;
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let step: { type?: string; content?: string };
      try { step = JSON.parse(line); } catch { continue; }
      if (!step || typeof step !== 'object') continue;
      if (step.type !== 'USER_INPUT' || typeof step.content !== 'string') continue;
      for (const block of step.content.matchAll(TALKER_CONTEXT_BLOCK)) {
        const inner = block[1] ?? '';
        for (const rawEntry of inner.split('\n')) {
          const mLine = TALKER_LINE.exec(rawEntry.trim());
          if (!mLine) continue;
          const [, ts, speaker, escapedText] = mLine;
          const key = `${ts}:${speaker}:${escapedText}`;
          if (seenTalkerEntries.has(key)) continue;
          seenTalkerEntries.add(key);
          let text = escapedText!;
          try { text = JSON.parse(`"${escapedText}"`); } catch { /* Keep raw if unescaping fails. */ }
          const role = speaker === 'user' ? 'user' : 'assistant';
          listener('thread/realtime/transcript/delta', { threadId: 'agy', role, delta: text });
          listener('thread/realtime/transcript/done', { threadId: 'agy', role, text });
        }
      }
    }
  };

  const syncTimer = setInterval(() => { syncTranscriptsFromBrain().catch((error: unknown) => console.error('voice transcript sync failed', error)); }, 700);
  syncTimer.unref();

  // For the log only: what the helper printed, and before the call is live the last screen of `agy`.
  // After that the screen is speech, which is never logged.
  let said = '';
  child.stderr.on('data', (chunk: Buffer) => { said = (said + chunk.toString('utf8')).slice(-2000); });
  const diagnosis = (how: string) => [how, onboardingBlocked ? 'stopped at onboarding' : '', said ? `stderr: ${said}` : '',
    !liveReady && ptyWindow ? `screen: ${redact(ptyWindow).replace(/\s+/g, ' ').slice(-400)}` : ''].filter(Boolean).join(', ');
  const failed = (error: DomainError, how: string) => Object.assign(error, { cause: diagnosis(how) });

  const onDied = (how: string) => {
    if (closed) return;
    closed = true;
    clearInterval(syncTimer);
    audioServer.close();
    terminate();
    readyReject?.(failed(onboardingBlocked ? new DomainError('unauthorized', m.live_poc_auth()) : new DomainError('internal_error', m.live_poc_error()), how));
    listener('process/closed', { reason: diagnosis(how) });
  };

  child.on('error', (error) => onDied(error.message));
  // `close` comes once the output is read to its end; a grandchild holding the pipes must not delay the end.
  child.on('close', (code, signal) => onDied(`exit ${code ?? signal}`));
  child.on('exit', (code, signal) => { setTimeout(() => onDied(`exit ${code ?? signal}`), 500).unref(); });

  child.stdout.on('data', (chunk: Buffer) => {
    if (closed) return;
    const clean = stripAnsi(chunk.toString('utf8'));
    ptyWindow = (ptyWindow + clean).slice(-16000);

    if (ONBOARDING_GATE.test(ptyWindow)) {
      onboardingBlocked = true;
      onDied('onboarding');
      return;
    }

    if (!voiceCommandSent && ptyWindow.includes('Type your message')) {
      voiceCommandSent = true;
      try { child.stdin.write('\x15/voice live\r'); } catch { onDied('input closed'); return; }
    }

    const statusMatch = LIVE_STATUS_BAR.exec(clean) ?? LIVE_STATUS_BAR.exec(ptyWindow);
    if (statusMatch) {
      const state = statusMatch[1]!.toLowerCase();
      if (!liveReady && (state === 'listening' || state === 'speaking' || state === 'thinking' || state === 'muted')) {
        liveReady = true;
        readyResolve?.();
      }
    }

    // Parse live TUI user partial speech ("You: ...") and spoken assistant lines ("● ...")
    for (const rawLine of clean.split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line.startsWith('You: ')) {
        const partial = line.slice(5).trim();
        if (partial) listener('thread/realtime/transcript/delta', { threadId: 'agy', role: 'user', delta: partial });
      } else if (liveReady && line.startsWith('● ') && !LIVE_STATUS_BAR.test(line)) {
        const spoken = line.slice(2).trim();
        if (spoken && !seenTuiAssistantLines.has(spoken)) {
          seenTuiAssistantLines.add(spoken);
          listener('thread/realtime/transcript/delta', { threadId: 'agy', role: 'assistant', delta: spoken });
          listener('thread/realtime/transcript/done', { threadId: 'agy', role: 'assistant', text: spoken });
        }
      }
    }
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(failed(new DomainError('internal_error', m.live_poc_error()), 'not listening after 20 s')), 20000);
      timeout.unref();
      readyResolve = () => { clearTimeout(timeout); resolve(); };
      readyReject = (err) => { clearTimeout(timeout); reject(err); };
    });
    // Wait briefly for the JETSKI-AUDIO/1 mic socket to connect; fall back to direct mode if agy plays locally.
    const bridged = await audioServer.waitForReady(1500);
    if (options.prompt && !closed) {
      const singleLine = options.prompt.replace(/[\r\n]+/g, ' ').trim();
      if (singleLine) child.stdin.write(`${singleLine}\r`);
    }
    return {
      audioMode: bridged ? 'bridged' : 'direct',
      pushAudio: (pcm16kBase64: string) => audioServer.pushAudio(pcm16kBase64),
      pullAudio: () => audioServer.pullAudio(),
      setMuted: (next: boolean) => audioServer.setMuted(next),
      sendFeedback: async (text: string) => {
        if (closed) return;
        const singleLine = text.replace(/[\r\n]+/g, ' ').slice(0, 4000).trim();
        if (singleLine) child.stdin.write(`${singleLine}\r`);
      },
      close: () => {
        if (closed) return;
        closed = true;
        clearInterval(syncTimer);
        audioServer.close();
        terminate();
      },
    };
  } catch (error) {
    closed = true;
    clearInterval(syncTimer);
    audioServer.close();
    terminate();
    throw error instanceof DomainError ? error : new DomainError('internal_error', m.live_poc_error());
  }
}
