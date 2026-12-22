import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { adapters, prepareProviderAuthentication, type AgentIsolationInput, type ProviderAuthenticationOptions, type RunOptions, type RunResult } from '@orqestria/providers';
import { ProviderProbeRunner } from '../src/execution/providerProbe.ts';

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });
const now = 1_000_000;
const secret = 'fixture-expired-access-token';
const expired = JSON.stringify({ claudeAiOauth: { accessToken: secret, refreshToken: 'fixture-private-refresh-token',
  expiresAt: now - 1, subscriptionType: 'max' } });
const ok = (stdout: string): RunResult => ({ exitCode: 0, signal: null, stdout, stderr: '', durationMs: 1,
  timedOut: false, cancelled: false, truncated: false });
const supported = async () => ({ supported: true as const, kind: 'macos-sandbox' as const, launcher: '/usr/bin/sandbox-exec' });

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'orqestria-auth-status-')); dirs.push(dir);
  const home = join(dir, 'runtime'); const owner = join(dir, 'owner');
  await Promise.all([home, owner].map(path => mkdir(path)));
  const readKeychain = vi.fn(async () => expired);
  const authenticate = vi.fn((options: ProviderAuthenticationOptions) => prepareProviderAuthentication({ ...options, readKeychain, now: () => now }));
  const isolate = vi.fn(async (input: AgentIsolationInput) => ({ ok: true as const, kind: 'macos-sandbox' as const,
    binary: '/sandbox', args: [input.binary, ...input.args], env: input.env ?? {} }));
  const run = vi.fn(async (_binary: string, _args: string[], options: RunOptions) => {
    options.onStderrLine?.(secret);
    return { ...ok(JSON.stringify({ loggedIn: true, authMethod: 'oauth_token', subscriptionType: 'max' })), stderr: secret };
  });
  const context = { home, originalHome: owner, env: { HOME: owner, USER: 'fixture-user' } };
  const deps = { authenticate, isolate, run, platform: 'darwin' as const, probeIsolation: supported };
  return { home, owner, context, deps, readKeychain, authenticate, isolate, run, runner: new ProviderProbeRunner(context, deps) };
}

describe('Claude native login status boundary', () => {
  it.each(['claude', '/opt/cli/claude', '/opt/cli/claude.exe'])('checks existing login through the sandbox for exact status command %s even when access token expired', async binary => {
    const f = await fixture(); const lines: string[] = [];
    const result = await f.runner.forProvider('claude-code')(binary, ['auth', 'status', '--json'], {
      cwd: f.home, timeoutMs: 30_000, onStderrLine: line => lines.push(line),
    });
    expect(result.exitCode).toBe(0);
    expect(adapters['claude-code'].parseAuth(result.stdout, result.exitCode)).toMatchObject({ state: 'logged_in', plan: 'max' });
    expect(f.authenticate.mock.calls[0]?.[0]).toMatchObject({ provider: 'claude-code', isolated: true, purpose: 'auth_status' });
    expect(f.isolate).toHaveBeenCalledOnce();
    expect(f.isolate.mock.calls[0]?.[0]).toMatchObject({ provider: 'claude-code', authorityHome: f.owner, env: { CLAUDE_CODE_OAUTH_TOKEN: secret } });
    expect(f.isolate.mock.calls[0]?.[0].trustedProviderSetup).not.toBe(true);
    expect(f.run.mock.calls[0]?.[0]).toBe('/sandbox');
    expect(f.run.mock.calls[0]?.[2].cwd).not.toBe(f.home);
    expect(JSON.stringify(f.isolate.mock.calls)).not.toContain('fixture-private-refresh-token');
    expect(result.stderr).toBe('••••'); expect(lines).toEqual(['••••']);
  });

  it.each([
    ['claude', ['auth', 'status', '--json', '--verbose']],
    ['claude', ['auth', 'status']],
    ['claude', ['-p', 'auth status --json']],
    ['claude', ['auth', 'status', '--json', '-p', 'run a prompt']],
    ['claude', ['models']],
    ['another-cli', ['auth', 'status', '--json']],
  ])('retains the execution lifetime guard for %s %j', async (binary, args) => {
    const f = await fixture();
    const result = await f.runner.forProvider('claude-code')(binary, args, { cwd: f.home, timeoutMs: 30_000 });
    expect(result.exitCode).toBe(1);
    expect(f.authenticate).toHaveBeenCalledOnce();
    expect(f.authenticate.mock.calls[0]?.[0]).not.toHaveProperty('purpose', 'auth_status');
    expect(await f.authenticate.mock.results[0]?.value).toEqual({ ok: false, reason: 'login_expiring' });
    expect(f.isolate).not.toHaveBeenCalled(); expect(f.run).not.toHaveBeenCalled();
  });

  it('says a launch was refused because there is no saved login', async () => {
    const f = await fixture();
    const authenticate = vi.fn(async (_options: ProviderAuthenticationOptions) => ({ ok: false as const, reason: 'login_missing' as const }));
    const runner = new ProviderProbeRunner(f.context, { ...f.deps, authenticate });
    expect(await runner.forProvider('antigravity')('agy', ['models'], { cwd: f.home, timeoutMs: 30_000 })).toMatchObject({ exitCode: 1, loginMissing: true });
    expect(f.run).not.toHaveBeenCalled();
  });

  it.each(['codex', 'antigravity'] as const)('cannot select Claude status credentials for provider %s', async provider => {
    const f = await fixture();
    const authenticate = vi.fn(async (_options: ProviderAuthenticationOptions) => ({ ok: false as const, reason: 'login_expiring' as const }));
    const runner = new ProviderProbeRunner(f.context, { ...f.deps, authenticate });
    expect((await runner.forProvider(provider)('claude', ['auth', 'status', '--json'], { cwd: f.home, timeoutMs: 30_000 })).exitCode).toBe(1);
    expect(authenticate.mock.calls[0]?.[0]).not.toHaveProperty('purpose', 'auth_status');
    expect(f.isolate).not.toHaveBeenCalled(); expect(f.run).not.toHaveBeenCalled();
  });

  it('keeps an unavailable sandbox ahead of native status and Keychain access', async () => {
    const f = await fixture();
    const runner = new ProviderProbeRunner(f.context, { ...f.deps, probeIsolation: async () => ({ supported: false, reason: 'probe_failed' }) });
    expect((await runner.forProvider('claude-code')('claude', ['auth', 'status', '--json'], { cwd: f.home, timeoutMs: 30_000 })).exitCode).toBe(1);
    expect(f.authenticate).not.toHaveBeenCalled(); expect(f.readKeychain).not.toHaveBeenCalled(); expect(f.run).not.toHaveBeenCalled();
  });

  it('leaves version and MCP config commands credential-free without extending setup write permissions to status', async () => {
    const f = await fixture();
    for (const args of [['--version'], ['mcp', 'list'], ['mcp', 'add', 'fixture'], ['mcp', 'remove', 'fixture']]) {
      expect((await f.runner.forProvider('claude-code')('claude', args, { cwd: f.home, timeoutMs: 30_000 })).exitCode).toBe(0);
    }
    expect(f.authenticate).not.toHaveBeenCalled(); expect(f.readKeychain).not.toHaveBeenCalled();
    expect(f.isolate.mock.calls.map(([input]) => input.trustedProviderSetup === true)).toEqual([false, false, true, true]);
  });
});
