import { describe, expect, it, vi } from 'vitest';
import { canWriteClaudeKeychain, writeClaudeKeychain } from '../src/claudeKeychain.ts';
import type { RunResult } from '../src/process.ts';

const service = 'Claude Code-credentials';
const account = 'owner';
const home = '/Users/owner';
const encoded = JSON.stringify({ claudeAiOauth: { accessToken: 'access-secret', refreshToken: 'refresh-secret' } });
const success: RunResult = { exitCode: 0, signal: null, timedOut: false, cancelled: false,
  durationMs: 1, stdout: '', stderr: '', truncated: false };

describe('Claude Keychain writer', () => {
  it('writes the selected record through stdin with no credential arguments or inherited environment', async () => {
    const run = vi.fn().mockResolvedValue(success);
    expect(canWriteClaudeKeychain(service, account, home, encoded)).toBe(true);
    expect(await writeClaudeKeychain(service, account, home, encoded, run)).toBe(true);
    expect(run).toHaveBeenCalledExactlyOnceWith('/usr/bin/security', ['-i'], {
      cwd: home, env: { HOME: home, USER: account, PATH: '/usr/bin:/bin' },
      timeoutMs: 10_000, maxBytes: 0, cleanupGroupOnExit: true,
      input: `add-generic-password -U -a 'owner' -s 'Claude Code-credentials' -w '${encoded}'\n`,
    });
    expect(JSON.stringify(run.mock.calls[0]?.slice(0, 2))).not.toContain('secret');
  });

  it('preserves JSON backslashes, apostrophes, quotes and shell metacharacters in the native parser', async () => {
    const run = vi.fn().mockResolvedValue(success);
    const document = String.raw`{"note":"a'b\\c\"d $HOME $(touch file) ` + '`' + String.raw` \n"}`;
    expect(await writeClaudeKeychain(service, account, home, document, run)).toBe(true);
    expect(run.mock.calls[0]?.[2].input).toBe(
      String.raw`add-generic-password -U -a 'owner' -s 'Claude Code-credentials' -w '{"note":"a\'b\\\\c\\"d $HOME $(touch file) `
        + '`' + String.raw` \\n"}'` + '\n');
  });

  it('supports a native 3048-byte document without hexadecimal doubling', async () => {
    const document = JSON.stringify({ value: 'x'.repeat(3036) });
    expect(Buffer.byteLength(document)).toBe(3048);
    expect(canWriteClaudeKeychain(service, account, home, document)).toBe(true);
  });

  it('accepts selected account suffixes', async () => {
    const run = vi.fn().mockResolvedValue(success);
    expect(await writeClaudeKeychain(`${service}-a09b1c2d`, 'owner.name-1', home, encoded, run)).toBe(true);
  });

  it.each([
    ['Other-credentials', account, home, encoded],
    ['Claude Code', account, home, encoded],
    [`${service}-arbitrary`, account, home, encoded],
    [service, 'owner\' -A', home, encoded],
    [service, '', home, encoded],
    [service, account, 'relative', encoded],
    [service, account, '/Users/owner\0', encoded],
    [service, account, home, 'not json'],
    [service, account, home, 'null'],
    [service, account, home, '[]'],
    [service, account, home, '{}\nhelp'],
    [service, account, home, '{\r"key":1}'],
    [service, account, home, '{}\0'],
  ])('rejects invalid inputs before spawning', async (item, user, directory, document) => {
    const run = vi.fn();
    expect(canWriteClaudeKeychain(item, user, directory, document)).toBe(false);
    expect(await writeClaudeKeychain(item, user, directory, document, run)).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it('checks the full UTF-8 command including quoting and newline against the native line limit', async () => {
    const prefix = `add-generic-password -U -a '${account}' -s '${service}' -w '`;
    const overhead = Buffer.byteLength(prefix + JSON.stringify({ value: '' }) + "'\n");
    const atLimit = JSON.stringify({ value: 'x'.repeat(4095 - overhead) });
    const belowLimit = JSON.stringify({ value: 'x'.repeat(4094 - overhead) });
    expect(canWriteClaudeKeychain(service, account, home, belowLimit)).toBe(true);
    expect(canWriteClaudeKeychain(service, account, home, atLimit)).toBe(false);
    expect(canWriteClaudeKeychain(service, account, home, JSON.stringify({ value: 'ő'.repeat(2048) }))).toBe(false);
    const run = vi.fn();
    expect(await writeClaudeKeychain(service, account, home, atLimit, run)).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it.each([{ exitCode: 1 }, { timedOut: true }, { cancelled: true }, { signal: 'SIGTERM' as const }, { exitCode: null }])(
    'does not accept failed or uncertain native writes: %j', async (failure) => {
      const run = vi.fn().mockResolvedValue({ ...success, ...failure, stderr: 'private credential diagnostic' });
      expect(await writeClaudeKeychain(service, account, home, encoded, run)).toBe(false);
      expect(run).toHaveBeenCalledTimes(1);
    });

  it('does not expose thrown native diagnostics', async () => {
    const run = vi.fn().mockRejectedValue(new Error('private credential diagnostic'));
    expect(await writeClaudeKeychain(service, account, home, encoded, run)).toBe(false);
  });
});
