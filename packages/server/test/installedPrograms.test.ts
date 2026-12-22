import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { appsCarrying, createInstalledPrograms, showProgram } from '../src/launch/installedPrograms.ts';
import { scratchDir } from './helpers.ts';

/** An app bundle under `root` whose executable is `name`. */
function bundle(root: string, folder: string, name: string): string {
  const macos = join(root, folder, 'Contents', 'MacOS');
  mkdirSync(macos, { recursive: true });
  const exe = join(macos, name);
  writeFileSync(exe, '#!/bin/sh\n');
  chmodSync(exe, 0o755);
  return exe;
}

function settingsDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)');
  return db;
}

describe('programs inside the installed apps', () => {
  it('finds a program an app bundle carries, deep under a shared folder, without looking inside other bundles', async () => {
    const root = scratchDir();
    const engine = bundle(root, 'Studio Games/Engine_5.4/Engine/Binaries/Mac/StudioEditor.app', 'StudioEditor');
    bundle(root, 'Modeler.app', 'Modeler');
    // A bundle nested inside another app's bundle is that app's business.
    bundle(root, 'Modeler.app/Contents/Helpers/StudioEditor.app', 'StudioEditor');
    expect(await appsCarrying('StudioEditor', [root])).toEqual([engine]);
    expect(await appsCarrying('Sculptor', [root, join(root, 'missing')])).toEqual([]);
  });

  it('skips hidden apps (an updater\'s old copies) and a program whose name differs only in case', async () => {
    const root = scratchDir();
    bundle(root, '.Modeler-1.2-backup.app', 'Modeler');
    bundle(root, 'Code Editor.app', 'Electron');
    const modeler = bundle(root, 'Modeler.app', 'Modeler');
    expect(await appsCarrying('Modeler', [root])).toEqual([modeler]);
    expect(await appsCarrying('electron', [root])).toEqual([]);
  });

  it('puts one found program on PATH and offers several as choices; a saved choice wins over several', async () => {
    const root = scratchDir();
    const modeler = bundle(root, 'Modeler.app', 'Modeler');
    const old = bundle(root, 'Audio/Tracker 3.4.app', 'Tracker');
    const fresh = bundle(root, 'Audio/Tracker 3.5.app', 'Tracker');
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin' };
    const db = settingsDb();
    const programs = createInstalledPrograms({ db, home: scratchDir(), roots: [root], env });

    expect(await programs.locate(['Modeler', 'Tracker', 'Sculptor'])).toEqual({ Tracker: [old, fresh] });
    expect(env.PATH).toBe(`/usr/bin:${join(root, 'Modeler.app', 'Contents', 'MacOS')}`);
    expect(modeler).toContain('Modeler.app');

    // The person picks the newer one, by the app or by the program file: it stays chosen on this computer.
    expect(programs.choose('Tracker', join(root, 'Audio/Tracker 3.5.app'))).toBe(fresh);
    const later: NodeJS.ProcessEnv = { PATH: '/usr/bin' };
    expect(await createInstalledPrograms({ db, home: scratchDir(), roots: [root], env: later }).locate(['Tracker'])).toEqual({});
    expect(later.PATH).toBe(`/usr/bin:${join(root, 'Audio/Tracker 3.5.app', 'Contents', 'MacOS')}`);
  });

  it('refuses an app or file that does not carry the program', () => {
    const root = scratchDir();
    bundle(root, 'Modeler.app', 'Modeler');
    const programs = createInstalledPrograms({ db: settingsDb(), home: scratchDir(), roots: [root], env: { PATH: '' } });
    expect(() => programs.choose('Tracker', join(root, 'Modeler.app'))).toThrow();
    expect(() => programs.choose('Tracker', join(root, 'nothing-here'))).toThrow();
  });

  it('lets the sandbox read a chosen app that lives inside the home folder', () => {
    const home = scratchDir();
    const exe = bundle(join(home, 'Applications'), 'Tracker.app', 'Tracker');
    const programs = createInstalledPrograms({ db: settingsDb(), home, roots: [], env: { PATH: '' } });
    programs.choose('Tracker', exe);
    expect(programs.readable()).toEqual([join(home, 'Applications', 'Tracker.app')]);
  });

  it('takes the program the person shows in the Mac dialog, or a copy they picked from the list', async () => {
    const root = scratchDir();
    const one = bundle(root, 'Tracker 3.4.app', 'Tracker');
    const programs = createInstalledPrograms({ db: settingsDb(), home: scratchDir(), roots: [root], env: { PATH: '' } });
    const prompts: string[] = [];
    const dialog = async (prompt: string) => { prompts.push(prompt); return join(root, 'Tracker 3.4.app'); };
    expect(await showProgram(programs, 'Tracker', undefined, { platform: 'darwin', dialog })).toBe(one);
    expect(prompts[0]).toContain('Tracker');
    expect(await showProgram(programs, 'Tracker', undefined, { platform: 'darwin', dialog: async () => null })).toBeNull();
    expect(await showProgram(programs, 'Tracker', one, { platform: 'linux', dialog })).toBe(one);
    await expect(showProgram(programs, 'Tracker', undefined, { platform: 'linux', dialog })).rejects.toThrow();
  });
});
