import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LogFile } from '../src/logFile.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'orq-log-'));
  dirs.push(dir);
  return dir;
}

describe('the log a tester can send', () => {
  it('writes each line with its time, into a folder it makes', () => {
    const dir = join(scratch(), 'Logs', 'Orqestria');
    const log = new LogFile({ dir, now: () => new Date('2026-10-22T18:00:00.000Z') });
    log.write('Orqestria runtime listening on http://127.0.0.1:4317');
    log.write('skills: 0 new');
    expect(log.path).toBe(join(dir, 'orqestria.log'));
    expect(readFileSync(log.path, 'utf8')).toBe('2026-10-22T18:00:00.000Z Orqestria runtime listening on http://127.0.0.1:4317\n2026-10-22T18:00:00.000Z skills: 0 new\n');
  });

  it('keeps the newest lines and one older file, so it never grows without end', () => {
    const dir = scratch();
    const log = new LogFile({ dir, maxBytes: 200 });
    for (let i = 0; i < 40; i++) log.write(`line ${i}`);
    expect(statSync(log.path).size).toBeLessThanOrEqual(200 + 60);
    expect(existsSync(`${log.path}.1`)).toBe(true);
    expect(readFileSync(log.path, 'utf8')).toContain('line 39');
  });

  it('never stops the app when it cannot write', () => {
    const blocked = join(scratch(), 'file');
    writeFileSync(blocked, 'not a folder');
    const log = new LogFile({ dir: join(blocked, 'Orqestria') });
    expect(() => log.write('hello')).not.toThrow();
  });
});
