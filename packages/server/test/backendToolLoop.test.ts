import { m } from '@orqestria/i18n';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// The fixture CLI is no real sign-in: the run never reads this computer's Keychain, whose expiring token
// would otherwise be renewed through the fixture and fail the run before the loop watch is reached.
vi.mock('@orqestria/providers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@orqestria/providers')>();
  return { ...actual, prepareProviderAuthentication: (options: Parameters<typeof actual.prepareProviderAuthentication>[0]) =>
    actual.prepareProviderAuthentication({ ...options, readKeychain: async () => null }) };
});
import { CliExecutionBackend, type ExecutionRequest } from '../src/execution/backend.ts';
import { cleanup, scratchDir } from './helpers.ts';

describe('the tool loop watch', () => {
  const dirs: string[] = [];
  const savedPath = process.env.PATH;
  afterEach(() => {
    process.env.PATH = savedPath;
    for (const dir of dirs.splice(0)) cleanup(dir);
  });

  it('ends a CLI that repeats the same call and result back to back as a stalled run, long before its frame', async () => {
    const root = scratchDir(); dirs.push(root);
    const cwd = join(root, 'project'); const bin = join(root, 'bin');
    mkdirSync(cwd); mkdirSync(bin);
    // A CLI that writes all the time, so the silence watch never fires: the same failing command, again and again.
    writeFileSync(join(bin, 'claude'), `#!${process.execPath}
let n = 0;
setInterval(() => {
  const id = 't' + n++;
  process.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'npm test' } }] } }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'Error: missing module' }] } }) + '\\n');
}, 20);
`);
    chmodSync(join(bin, 'claude'), 0o755); process.env.PATH = `${bin}:${savedPath}`;
    const backend = new CliExecutionBackend({ mcpDir: join(root, 'run-mcp'), home: join(root, 'runtime'), timeoutMs: 30_000 });
    const started = Date.now();
    const result = await backend.run({
      agent: { provider: 'claude-code', name: 'Fixture' } as ExecutionRequest['agent'], model: null, mode: 'read_only', cwd,
      prompt: 'work', role: 'lead', phase: 'implementation', signal: new AbortController().signal,
    });
    expect(result, JSON.stringify(result)).toMatchObject({ ok: false, cancelled: false, timedOut: true, stalled: true, errorClass: 'timeout' });
    expect(result.log).toContain(m.srv_core_run_looped({ calls: 10, tool: 'Bash' }));
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 20_000);
});
