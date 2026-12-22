import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { antigravity, claudeCode, codex, probe, type ProviderAdapter, type RunResult } from '../src/index.ts';

const providers = [codex, claudeCode, antigravity];
const status = new Map<ProviderAdapter, string>([
  [codex, 'Logged in using ChatGPT\n'],
  [claudeCode, JSON.stringify({ loggedIn: true, authMethod: 'oauth_token', subscriptionType: 'max' })],
  [antigravity, 'gemini-test\tGemini test\n'],
]);
const answer = (changes: Partial<RunResult> = {}): RunResult => ({
  exitCode: 0, signal: null, stdout: '', stderr: '', durationMs: 1,
  timedOut: false, cancelled: false, truncated: false, ...changes,
});

describe('authentication evidence', () => {
  it.each(providers)('$id reports operational failures as check errors', (adapter) => {
    for (const text of ['sandbox: protected auth path denied', 'spawn ENOENT', 'ECONNREFUSED', '']) {
      expect(adapter.parseAuth(text, 1).state).toBe('error');
    }
    expect(adapter.parseAuth('unexpected output', 0).state).toBe('error');
    expect(adapter.parseAuth(status.get(adapter)!, null).state).toBe('error');
  });

  it('recognizes explicit Codex sign-out before any logged-in substring', () => {
    expect(codex.parseAuth('Not logged in\n', 0).state).toBe('logged_out');
    expect(codex.parseAuth('Not logged in\n', 1).state).toBe('logged_out');
  });

  it('does not expose an API key through the Codex auth method', () => {
    expect(codex.parseAuth('Logged in using an API key - sk-proj-sensitive\n', 0)).toEqual({
      state: 'logged_in', method: 'API key', source: 'codex login status',
    });
    // codex-cli 0.172 words a saved key this way, after its PATH-alias warning in a sandbox.
    expect(codex.parseAuth('WARNING: proceeding, even though we could not create PATH aliases: Permission denied (os error 13)\nAPI key configured - ***\nAuthentication is checked when you send a request.\n', 0)).toEqual({
      state: 'logged_in', method: 'API key', source: 'codex login status',
    });
  });

  it('requires a boolean Claude auth status, retaining its valid account metadata', () => {
    expect(claudeCode.parseAuth(status.get(claudeCode)!, 0)).toMatchObject({ state: 'logged_in', method: 'oauth_token', plan: 'max' });
    expect(claudeCode.parseAuth('{"loggedIn":false}', 1).state).toBe('logged_out');
    for (const text of ['{}', '{"loggedIn":"false"}', 'null', 'invalid JSON']) {
      expect(claudeCode.parseAuth(text, 0).state).toBe('error');
    }
    expect(claudeCode.parseAuth(status.get(claudeCode)!, 1).state).toBe('error');
  });

  it('requires explicit Antigravity sign-out evidence, not a mention of auth', () => {
    expect(antigravity.parseAuth('Not logged in. Please run agy login.', 1).state).toBe('logged_out');
    expect(antigravity.parseAuth('Authentication required. Please sign in.', 1).state).toBe('logged_out');
    for (const text of ['Authentication service unavailable', 'Failed to read auth config', 'Failed to launch login helper']) {
      expect(antigravity.parseAuth(text, 1).state).toBe('error');
    }
    expect(antigravity.parseAuth('\t\n', 0).state).toBe('error');
  });
});

describe('CLI authentication probes', () => {
  let cwd: string;
  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'orqestria-auth-probe-'));
    // On Windows a program on PATH is found by its PATHEXT extension.
    await Promise.all(providers.map((adapter) => writeFile(join(cwd, process.platform === 'win32' ? `${adapter.binary}.cmd` : adapter.binary), '', { mode: 0o700 })));
    vi.stubEnv('PATH', cwd);
  });
  afterEach(async () => { vi.unstubAllEnvs(); await rm(cwd, { recursive: true, force: true }); });

  it.each(providers)('$id reads auth status on stderr even when stdout contains a warning', async (adapter) => {
    const run = async (_binary: string, args: string[]) => args[0] === '--version'
      ? answer({ stdout: '1.0.0' })
      : answer({ stdout: 'Warning: update available', stderr: status.get(adapter)! });
    expect((await probe(adapter, cwd, { run })).auth.state).toBe('logged_in');
  });

  it.each(providers)('$id never trusts partial status after interruption', async (adapter) => {
    for (const failure of [
      { timedOut: true }, { cancelled: true }, { exitCode: null }, { signal: 'SIGTERM' as const }, { truncated: true },
    ]) {
      const run = async (_binary: string, args: string[]) => args[0] === '--version'
        ? answer({ stdout: '1.0.0' })
        : answer({ stdout: status.get(adapter)!, ...failure });
      expect((await probe(adapter, cwd, { run })).auth.state).toBe('error');
    }
  });

  it.each(providers)('$id does not leak thrown runner errors or reject the entire probe batch', async (adapter) => {
    const run = async () => { throw new Error('sandbox failed: private-token'); };
    const results = await Promise.all(providers.map((provider) => probe(provider, cwd, {
      run: provider === adapter ? run : async (_binary, args) => answer({ stdout: args[0] === '--version' ? '1.0.0' : status.get(provider)! }),
    })));
    expect(results.find((result) => result.provider === adapter.id)?.auth.state).toBe('error');
    expect(results.filter((result) => result.provider !== adapter.id).every((result) => result.auth.state === 'logged_in')).toBe(true);
    expect(JSON.stringify(results)).not.toContain('private-token');
  });

  it('says why a check failed, in words that carry no CLI output', async () => {
    const reasons: Array<[Partial<RunResult>, RegExp]> = [
      [{ timedOut: true }, /timed out/],
      [{ exitCode: 127, stdout: 'secret-token', stderr: 'node: not found' }, /exit 127/],
      [{ signal: 'SIGKILL' }, /SIGKILL/],
    ];
    for (const [failure, reason] of reasons) {
      const run = async (_binary: string, args: string[]) => args[0] === '--version' ? answer({ stdout: '1.0.0' }) : answer(failure);
      const result = await probe(claudeCode, cwd, { run });
      expect(result.auth.state).toBe('error');
      expect(result.error).toMatch(reason);
      expect(result.error).not.toContain('secret-token');
    }
    const thrown = await probe(codex, cwd, { run: async () => { throw new Error('private-token'); } });
    expect(thrown.error).toMatch(/could not start/);
  });

  it.each(providers)('$id is signed out when the runtime found no saved login to start it with', async (adapter) => {
    const run = async (_binary: string, args: string[]) => args[0] === '--version' ? answer({ stdout: '1.0.0' })
      : answer({ exitCode: 1, stderr: 'any wording, in any language', loginMissing: true });
    const result = await probe(adapter, cwd, { run });
    expect(result.auth.state).toBe('logged_out');
    expect(result.error).toBeUndefined();
  });

  it('keeps what a failed check printed for the log, apart from the reason and without secrets', async () => {
    const stderr = `${'noise '.repeat(200)}\nError loading configuration for person@example.com with sk-proj-abcdefghijklmnop1234: Permission denied`;
    const run = async (_binary: string, args: string[]) => args[0] === '--version' ? answer({ stdout: '1.0.0' }) : answer({ exitCode: 1, stderr });
    const result = await probe(codex, cwd, { run });
    expect(result.errorDetail).toContain('Permission denied');
    expect(result.errorDetail).not.toMatch(/person@example\.com|sk-proj|\n/);
    expect(result.errorDetail!.length).toBeLessThanOrEqual(400);
    expect(result.error).not.toContain('Permission denied');
  });

  it('checks auth even if the unrelated version command throws', async () => {
    const run = async (_binary: string, args: string[]) => {
      if (args[0] === '--version') throw new Error('version unavailable');
      return answer({ stdout: status.get(codex)! });
    };
    expect(await probe(codex, cwd, { run })).toMatchObject({ installed: true, auth: { state: 'logged_in' } });
  });

  it('treats contradictory stdout/stderr evidence as an error', async () => {
    const run = async () => answer({ stdout: 'Not logged in', stderr: 'Logged in using ChatGPT' });
    expect((await probe(codex, cwd, { run })).auth.state).toBe('error');
  });

  it('retains unknown for adapters with no authentication command', async () => {
    const adapter: ProviderAdapter = { ...codex, authArgs: () => null };
    expect((await probe(adapter, cwd, { run: async () => answer() })).auth.state).toBe('unknown');
  });
});
