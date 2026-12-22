import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NativeFolderChooser } from '../src/nativeFolder.ts';
import { cleanup, scratchDir } from './helpers.ts';

let dir: string;

afterEach(() => cleanup(dir));

describe("The Mac's own folder dialog", () => {
  it('opens nothing off a Mac', async () => {
    dir = scratchDir();
    const dialog = vi.fn();
    const chooser = new NativeFolderChooser({ platform: 'linux', home: dir, dialog });
    expect(await chooser.choose('Choose', dir)).toEqual({ opened: false, path: null, empty: false });
    expect(dialog).not.toHaveBeenCalled();
  });

  it('starts at the nearest folder that exists and tells an empty choice from a full one', async () => {
    dir = scratchDir();
    mkdirSync(join(dir, 'Code', 'empty'), { recursive: true });
    writeFileSync(join(dir, 'Code', 'notes.txt'), 'x');
    let answer = join(dir, 'Code', 'empty');
    const starts: string[] = [];
    const chooser = new NativeFolderChooser({ platform: 'darwin', home: dir, dialog: async (_prompt, start) => { starts.push(start); return answer; } });
    expect(await chooser.choose('Choose', join(dir, 'Code', 'not', 'yet'))).toEqual({ opened: true, path: answer, empty: true });
    answer = join(dir, 'Code');
    expect(await chooser.choose('Choose', null)).toEqual({ opened: true, path: answer, empty: false });
    expect(starts).toEqual([join(dir, 'Code'), dir]);
  });

  it('shows one dialog at a time and falls back when it cannot open', async () => {
    dir = scratchDir();
    let answer!: (path: string | null) => void;
    const dialog = vi.fn(() => new Promise<string | null>((resolve) => { answer = resolve; }));
    const chooser = new NativeFolderChooser({ platform: 'darwin', home: dir, dialog });
    const first = chooser.choose('Choose', dir);
    const second = chooser.choose('Choose', dir);
    await vi.waitFor(() => expect(dialog).toHaveBeenCalledTimes(1));
    answer(null);
    expect(await first).toEqual({ opened: true, path: null, empty: false });
    expect(await second).toEqual({ opened: true, path: null, empty: false });
    const broken = new NativeFolderChooser({ platform: 'darwin', home: dir, dialog: async () => { throw new Error('no window server'); } });
    expect(await broken.choose('Choose', dir)).toEqual({ opened: false, path: null, empty: false });
  });
});
