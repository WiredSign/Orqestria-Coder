import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultHome } from '../../server/src/config.ts';
import { dataFolder } from '../src/dataFolder.ts';
import { choosePort } from '../src/portChoice.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'orq-mac-'));
  dirs.push(dir);
  return dir;
}

describe('the data folder', () => {
  it('follows the runtime’s rule', () => {
    const home = scratch();
    expect(dataFolder({}, home)).toBe(join(home, '.orqestria'));
    mkdirSync(join(home, '.codersai'));
    expect(dataFolder({}, home)).toBe(join(home, '.codersai'));
    mkdirSync(join(home, '.orqestria'));
    expect(dataFolder({}, home)).toBe(join(home, '.codersai'));
    writeFileSync(join(home, '.orqestria', 'token'), 'x');
    expect(dataFolder({}, home)).toBe(join(home, '.orqestria'));
    expect(dataFolder({ ORQESTRIA_HOME: 'elsewhere' }, home)).toBe(join(process.cwd(), 'elsewhere'));
  });

  it('agrees with the runtime on this Mac', () => {
    expect(dataFolder({}, homedir())).toBe(defaultHome());
  });
});

describe('choosing the port', () => {
  const free = async () => true;
  const taken = async () => false;
  const ours = async () => true;
  const notOurs = async () => false;

  it('takes 4317 when Orqestria already answers there', async () => {
    expect(await choosePort({ folder: scratch(), isFree: taken, isOurs: ours, freePort: async () => 5000 })).toEqual({ port: 4317, attach: true });
  });

  it('takes 4317 when it is free', async () => {
    expect(await choosePort({ folder: scratch(), isFree: free, isOurs: notOurs, freePort: async () => 5000 })).toEqual({ port: 4317, attach: false });
  });

  it('keeps a port it chose before', async () => {
    const folder = scratch();
    writeFileSync(join(folder, 'shell.json'), JSON.stringify({ port: 5123 }));
    const isFree = async (port: number) => port === 5123;
    expect(await choosePort({ folder, isFree, isOurs: notOurs, freePort: async () => 5000 })).toEqual({ port: 5123, attach: false });
  });

  it('stays on the port it chose before, even when 4317 is free again', async () => {
    const folder = scratch();
    writeFileSync(join(folder, 'shell.json'), JSON.stringify({ port: 5123 }));
    expect(await choosePort({ folder, isFree: free, isOurs: notOurs, freePort: async () => 5000 })).toEqual({ port: 5123, attach: false });
  });

  it('still shows the Orqestria that already answers on 4317, whatever port it saved', async () => {
    const folder = scratch();
    writeFileSync(join(folder, 'shell.json'), JSON.stringify({ port: 5123 }));
    const isOurs = async (port: number) => port === 4317;
    expect(await choosePort({ folder, isFree: free, isOurs, freePort: async () => 5000 })).toEqual({ port: 4317, attach: true });
  });

  it('remembers 4317 when the saved port is taken, so it does not switch back later', async () => {
    const folder = scratch();
    writeFileSync(join(folder, 'shell.json'), JSON.stringify({ port: 5123 }));
    const isFree = async (port: number) => port === 4317;
    expect(await choosePort({ folder, isFree, isOurs: notOurs, freePort: async () => 5000 })).toEqual({ port: 4317, attach: false });
    expect(JSON.parse(readFileSync(join(folder, 'shell.json'), 'utf8'))).toEqual({ port: 4317 });
  });

  it('picks a free port once and remembers it', async () => {
    const folder = scratch();
    expect(await choosePort({ folder, isFree: taken, isOurs: notOurs, freePort: async () => 5432 })).toEqual({ port: 5432, attach: false });
    expect(JSON.parse(readFileSync(join(folder, 'shell.json'), 'utf8'))).toEqual({ port: 5432 });
  });
});
