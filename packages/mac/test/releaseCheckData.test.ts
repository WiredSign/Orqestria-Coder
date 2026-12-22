import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkAppRuntime } from '../scripts/build.ts';

afterEach(() => vi.restoreAllMocks());

// This verifies the Mac bundle's executable layout, not the Windows/WSL installer.
describe.skipIf(process.platform === 'win32')('release verification data preservation', () => {
  it.each([false, true])('preserves and reports the runtime home after a check (fails: %s)', async (fails) => {
    // This synthetic runtime writes a JSON marker, never a database. Even the RED run
    // therefore cannot delete a database; the test leaves its own fixture in place.
    const scratch = mkdtempSync(join(tmpdir(), 'orqestria-release-data-test-'));
    const app = join(scratch, 'Orqestria.app');
    const resources = join(app, 'Contents', 'Resources');
    const runtimeDir = join(resources, 'runtime');
    mkdirSync(join(runtimeDir, 'node_modules'), { recursive: true });
    mkdirSync(join(resources, 'node'), { recursive: true });
    symlinkSync(process.execPath, join(resources, 'node', 'node'));
    writeFileSync(join(runtimeDir, 'orqestria.mjs'), `
      import { writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      import { createServer } from 'node:http';
      writeFileSync(join(process.env.ORQESTRIA_HOME, 'verification.json'), JSON.stringify({ pid: process.pid }));
      if (${fails}) { console.error('synthetic verification failure'); process.exit(2); }
      createServer((_req, res) => { res.writeHead(200); res.end('ok'); }).listen(Number(process.argv.at(-2)), '127.0.0.1');
    `);
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});

    const result = checkAppRuntime({ app, runtimeDir, scratch });
    if (fails) await expect(result).rejects.toThrow('synthetic verification failure');
    else await result;

    const homes = readdirSync(scratch).filter((entry) => entry.startsWith('mac-check-'));
    expect(homes).toHaveLength(1);
    const home = join(scratch, homes[0]!);
    expect(existsSync(join(home, 'verification.json'))).toBe(true);
    const { pid } = JSON.parse(readFileSync(join(home, 'verification.json'), 'utf8')) as { pid: number };
    expect(() => process.kill(pid, 0)).toThrow();
    expect(output.mock.calls.flat().join('\n')).toContain(home);
  });
});
