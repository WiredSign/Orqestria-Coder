/**
 * The compile is skipped only when it would produce what is already on disk: same catalogs, same
 * project settings, same compiler, same build script, and a complete output. In every other case,
 * and whenever a record of the last compile cannot be trusted, it compiles. These tests drive
 * ensureCompiled with a fake compile function in a scratch folder, so they count compiles instead
 * of timing them and never touch the real src/paraglide.
 */
import { spawnSync } from 'node:child_process';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { computeFingerprint, ensureCompiled, findInstalledVersion, readStamp, stampPath, type EnsureOptions, type FreshnessConfig } from '../src/freshness.ts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const OUTPUTS = ['messages.js', 'runtime.js', 'messages/common_hello.js', 'messages/task_hello.js'];

const spies: { mockRestore(): void }[] = [];
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

/**
 * Makes the next `times` calls of fs[name] whose first argument matches fail with `code` (all of them
 * for Infinity), the way Windows does while a scanner or another run holds a file for a moment.
 */
function failing(name: 'rmSync' | 'renameSync' | 'writeFileSync', match: (path: string) => boolean, times: number, code: string) {
  const real = fs[name] as (...args: unknown[]) => unknown;
  let left = times;
  let refused = 0;
  spies.push(
    vi.spyOn(fs, name).mockImplementation(((...args: unknown[]) => {
      if (match(String(args[0])) && left-- > 0) {
        refused++;
        throw Object.assign(new Error(`${code}: injected failure`), { code });
      }
      return real(...args);
    }) as never),
  );
  return { refused: () => refused };
}

/** A scratch project: two catalog namespaces, project settings, a build script and an output folder. */
function workspace(outName = 'out') {
  const root = mkdtempSync(join(tmpdir(), 'orq-i18n-fresh-'));
  roots.push(root);
  const path = (rel: string) => join(root, ...rel.split('/'));
  const write = (rel: string, content: string) => {
    mkdirSync(dirname(path(rel)), { recursive: true });
    writeFileSync(path(rel), content);
    return path(rel);
  };
  for (const namespace of ['common', 'task']) {
    for (const locale of ['en', 'hu', 'de']) write(`messages/${namespace}/${locale}.json`, JSON.stringify({ [`${namespace}_hello`]: `${locale} hello` }));
  }
  write('project.inlang/settings.json', '{"baseLocale":"en"}');
  write('src/build.ts', '// the compiler script');
  const state = {
    versions: { '@inlang/paraglide-js': '2.29.0', '@inlang/plugin-message-format': '4.5.4' } as Record<string, string | undefined>,
    options: { strategy: ['baseLocale'], emitTsDeclarations: true } as unknown,
  };
  const config = (): FreshnessConfig => ({
    messagesDir: path('messages'),
    files: { 'project.inlang/settings.json': path('project.inlang/settings.json'), 'src/build.ts': path('src/build.ts') },
    versions: state.versions,
    options: state.options,
    outDir: path(outName),
  });
  const produce = async () => {
    for (const file of OUTPUTS) write(`${outName}/${file}`, `// ${file}`);
    return 2;
  };
  const compile = vi.fn(produce);
  const run = (options: EnsureOptions = {}, fn: () => Promise<number> = compile) => ensureCompiled(config(), fn, { lockPollMs: 5, ...options });
  return { root, path, write, state, config, produce, compile, run, lockPath: path(`${outName}.lock`) };
}
type Workspace = ReturnType<typeof workspace>;

/** Compiles once, so the next run starts from fresh output. */
async function compiled(ws: Workspace) {
  await ws.run();
  ws.compile.mockClear();
}

describe('the compile is skipped', () => {
  it('compiles when nothing was compiled before, and records it', async () => {
    const ws = workspace();
    expect(await ws.run()).toEqual({ compiled: true, count: 2 });
    expect(ws.compile).toHaveBeenCalledTimes(1);
    expect(readStamp(ws.path('out'))?.fingerprint).toBe(computeFingerprint(ws.config()));
  });

  it('when nothing it depends on changed, and says how many messages are there', async () => {
    const ws = workspace();
    await ws.run();
    expect(await ws.run()).toEqual({ compiled: false, count: 2 });
    expect(await ws.run()).toEqual({ compiled: false, count: 2 });
    expect(ws.compile).toHaveBeenCalledTimes(1);
  });

  it('when a file that is no catalog appears in the messages folder', async () => {
    const ws = workspace();
    await compiled(ws);
    ws.write('messages/.DS_Store', 'finder');
    ws.write('messages/common/notes.txt', 'translator notes');
    expect((await ws.run()).compiled).toBe(false);
    expect(ws.compile).not.toHaveBeenCalled();
  });

  it('with the same fingerprint wherever the project folder lives', () => {
    expect(computeFingerprint(workspace().config())).toBe(computeFingerprint(workspace().config()));
  });
});

describe('the compile runs', () => {
  it('when a catalog value changed', async () => {
    const ws = workspace();
    await compiled(ws);
    ws.write('messages/common/hu.json', JSON.stringify({ common_hello: 'szia!' }));
    expect(await ws.run()).toMatchObject({ compiled: true });
    expect(ws.compile).toHaveBeenCalledTimes(1);
    expect((await ws.run()).compiled).toBe(false);
  });

  it('when a catalog file was added', async () => {
    const ws = workspace();
    await compiled(ws);
    ws.write('messages/board/en.json', JSON.stringify({ board_hello: 'hello' }));
    expect((await ws.run()).compiled).toBe(true);
  });

  it('when a catalog file was removed', async () => {
    const ws = workspace();
    await compiled(ws);
    rmSync(ws.path('messages/task/de.json'));
    expect((await ws.run()).compiled).toBe(true);
  });

  it('when a catalog file was renamed, content unchanged', async () => {
    const ws = workspace();
    await compiled(ws);
    // Same place in the sorted list, same content: only the name differs.
    ws.write('messages/task/dee.json', readFileSync(ws.path('messages/task/de.json'), 'utf8'));
    rmSync(ws.path('messages/task/de.json'));
    expect((await ws.run()).compiled).toBe(true);
  });

  it('when a catalog is a symlink and its target changes', async (context) => {
    const ws = workspace();
    await compiled(ws);
    const target = ws.write('shared/board-en.json', JSON.stringify({ board_hello: 'hello' }));
    mkdirSync(ws.path('messages/board'), { recursive: true });
    try {
      symlinkSync(target, ws.path('messages/board/en.json'));
    } catch {
      return context.skip(); // no permission to make symlinks (Windows without developer mode)
    }
    expect((await ws.run()).compiled).toBe(true);
    expect((await ws.run()).compiled).toBe(false);
    ws.write('shared/board-en.json', JSON.stringify({ board_hello: 'hello there' }));
    expect((await ws.run()).compiled).toBe(true);
  });

  it('when the project settings changed', async () => {
    const ws = workspace();
    await compiled(ws);
    ws.write('project.inlang/settings.json', '{"baseLocale":"en","locales":["en","hu"]}');
    expect((await ws.run()).compiled).toBe(true);
  });

  it('when the compiler version changed', async () => {
    const ws = workspace();
    await compiled(ws);
    ws.state.versions['@inlang/paraglide-js'] = '2.30.0';
    expect((await ws.run()).compiled).toBe(true);
  });

  it('when the message-format plugin version changed', async () => {
    const ws = workspace();
    await compiled(ws);
    ws.state.versions['@inlang/plugin-message-format'] = '4.6.0';
    expect((await ws.run()).compiled).toBe(true);
  });

  it('when the compiler or a plugin is no longer installed', async () => {
    const ws = workspace();
    await compiled(ws);
    ws.state.versions['@inlang/plugin-message-format'] = undefined;
    expect((await ws.run()).compiled).toBe(true);
  });

  it('when the compiler options changed', async () => {
    const ws = workspace();
    await compiled(ws);
    ws.state.options = { strategy: ['baseLocale'], emitTsDeclarations: false };
    expect((await ws.run()).compiled).toBe(true);
  });

  it('when the build script itself changed', async () => {
    const ws = workspace();
    await compiled(ws);
    ws.write('src/build.ts', '// the compiler script, now different');
    expect((await ws.run()).compiled).toBe(true);
  });

  it('when a compiled file is missing', async () => {
    const ws = workspace();
    await compiled(ws);
    rmSync(ws.path('out/messages/task_hello.js'));
    expect((await ws.run()).compiled).toBe(true);
    expect(existsSync(ws.path('out/messages/task_hello.js'))).toBe(true);
  });

  it('when a compiled file is cut short', async () => {
    const ws = workspace();
    await compiled(ws);
    truncateSync(ws.path('out/runtime.js'), 3);
    expect((await ws.run()).compiled).toBe(true);
  });

  it('when the output holds a file the compile would not write', async () => {
    const ws = workspace();
    await compiled(ws);
    ws.write('out/messages/left_over.js', '// from an older catalog');
    expect((await ws.run()).compiled).toBe(true);
  });

  it('when there is no output folder at all', async () => {
    const ws = workspace();
    await compiled(ws);
    rmSync(ws.path('out'), { recursive: true });
    expect((await ws.run()).compiled).toBe(true);
  });

  it('when the record of the last compile is unreadable or from another format', async () => {
    const ws = workspace();
    await compiled(ws);
    const stamp = stampPath(ws.path('out'));
    const good = readFileSync(stamp, 'utf8');
    for (const bad of ['', '{', 'null', '[]', '{"fingerprint":1}', good.replace(/"schema":\s*\d+/, '"schema":0')]) {
      writeFileSync(stamp, bad);
      expect((await ws.run()).compiled, bad).toBe(true);
      expect((await ws.run()).compiled).toBe(false);
    }
  });

  it('on --force, and records the result for the next run', async () => {
    const ws = workspace();
    await compiled(ws);
    expect((await ws.run({ force: true })).compiled).toBe(true);
    expect(ws.compile).toHaveBeenCalledTimes(1);
    expect((await ws.run()).compiled).toBe(false);
  });

  it('even when a leftover temporary file sits in the output, which is not output', async () => {
    const ws = workspace();
    await compiled(ws);
    ws.write('out/messages.js.tmp-123-1', 'half a file');
    expect((await ws.run()).compiled).toBe(false);
  });
});

describe('an interrupted compile', () => {
  it('leaves no record that claims fresh output, and the next run compiles', async () => {
    const ws = workspace();
    ws.compile.mockImplementationOnce(async () => {
      ws.write('out/messages.js', '// the first file only');
      throw new Error('killed halfway');
    });
    await expect(ws.run()).rejects.toThrow('killed halfway');
    expect(readStamp(ws.path('out'))).toBeUndefined();
    expect(existsSync(stampPath(ws.path('out')))).toBe(false);
    expect((await ws.run()).compiled).toBe(true);
    expect(ws.compile).toHaveBeenCalledTimes(2);
    expect((await ws.run()).compiled).toBe(false);
  });

  it('is not forgiven when the catalogs are put back to what the old record describes', async () => {
    const ws = workspace();
    await compiled(ws);
    const original = readFileSync(ws.path('messages/common/en.json'), 'utf8');
    ws.write('messages/common/en.json', JSON.stringify({ common_hello: 'changed' }));
    ws.compile.mockImplementationOnce(async () => {
      // Overwrites a compiled file with different text of the same length, then dies.
      ws.write('out/messages/common_hello.js', 'x'.repeat('// messages/common_hello.js'.length));
      throw new Error('killed halfway');
    });
    await expect(ws.run()).rejects.toThrow('killed halfway');
    ws.write('messages/common/en.json', original);
    expect((await ws.run()).compiled).toBe(true);
    expect(readFileSync(ws.path('out/messages/common_hello.js'), 'utf8')).toBe('// messages/common_hello.js');
  });

  it('removes the old record before the compile starts, and writes the new one after it ended', async () => {
    const ws = workspace();
    await compiled(ws);
    ws.state.versions['@inlang/paraglide-js'] = '2.30.0';
    let during: unknown = 'not looked at';
    ws.compile.mockImplementationOnce(async () => {
      during = readStamp(ws.path('out'));
      return ws.produce();
    });
    await ws.run();
    expect(during).toBeUndefined();
    expect(readStamp(ws.path('out'))?.fingerprint).toBe(computeFingerprint(ws.config()));
  });

  it('writes no record when the catalogs changed while it ran, so the next run compiles again', async () => {
    const ws = workspace();
    ws.compile.mockImplementationOnce(async () => {
      ws.write('messages/common/en.json', JSON.stringify({ common_hello: 'edited during the compile' }));
      return ws.produce();
    });
    expect((await ws.run()).compiled).toBe(true);
    expect(readStamp(ws.path('out'))).toBeUndefined();
    expect((await ws.run()).compiled).toBe(true);
    expect((await ws.run()).compiled).toBe(false);
  });

  it('writes the record without leaving temporary files behind', async () => {
    const ws = workspace();
    await ws.run();
    const names = [...readdirSync(ws.root, { recursive: true }).map(String), ...readdirSync(ws.path('out'), { recursive: true }).map(String)];
    expect(names.filter((n) => n.includes('.tmp-'))).toEqual([]);
  });
});

describe('two runs at once', () => {
  it('compile once: the second waits for the first and finds the output fresh', async () => {
    const ws = workspace();
    const slow = vi.fn(async () => {
      await sleep(80);
      return ws.produce();
    });
    const [a, b] = await Promise.all([ws.run({}, slow), ws.run({}, slow)]);
    expect(slow).toHaveBeenCalledTimes(1);
    expect([a.compiled, b.compiled].sort()).toEqual([false, true]);
    expect(a.count).toBe(2);
    expect(b.count).toBe(2);
    expect(existsSync(ws.lockPath)).toBe(false);
  });

  it('never run their compiles side by side, even when both are forced', async () => {
    const ws = workspace();
    let active = 0;
    let most = 0;
    const slow = vi.fn(async () => {
      most = Math.max(most, ++active);
      await sleep(40);
      active--;
      return ws.produce();
    });
    await Promise.all([ws.run({ force: true }, slow), ws.run({ force: true }, slow), ws.run({ force: true }, slow)]);
    expect(slow).toHaveBeenCalledTimes(3);
    expect(most).toBe(1);
    expect(readStamp(ws.path('out'))?.fingerprint).toBe(computeFingerprint(ws.config()));
  });

  it('is not waited for by a run that finds the output fresh', async () => {
    const ws = workspace();
    await compiled(ws);
    mkdirSync(ws.lockPath);
    writeFileSync(join(ws.lockPath, 'owner.json'), JSON.stringify({ pid: process.pid, token: 'another-run' }));
    expect(await ws.run({ lockWaitMs: 50 })).toEqual({ compiled: false, count: 2 });
    expect(existsSync(ws.lockPath)).toBe(true);
  });
});

describe('the lock', () => {
  it('is gone after a compile, and after one that failed', async () => {
    const ws = workspace();
    await ws.run();
    expect(existsSync(ws.lockPath)).toBe(false);
    ws.compile.mockImplementationOnce(async () => {
      throw new Error('boom');
    });
    await expect(ws.run({ force: true })).rejects.toThrow('boom');
    expect(existsSync(ws.lockPath)).toBe(false);
  });

  it('is taken over when the run that held it is no longer there', async () => {
    const ws = workspace();
    const dead = spawnSync(process.execPath, ['-e', '0']).pid!;
    mkdirSync(ws.lockPath);
    writeFileSync(join(ws.lockPath, 'owner.json'), JSON.stringify({ pid: dead, token: 'dead-run' }));
    const started = Date.now();
    expect((await ws.run({ lockWaitMs: 30_000, lockStaleMs: 600_000 })).compiled).toBe(true);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(existsSync(ws.lockPath)).toBe(false);
  });

  it('is taken over when nobody has touched it for the stale time', async () => {
    const ws = workspace();
    mkdirSync(ws.lockPath);
    writeFileSync(join(ws.lockPath, 'owner.json'), JSON.stringify({ pid: process.pid, token: 'hung-run' }));
    const long = new Date(Date.now() - 600_000);
    utimesSync(ws.lockPath, long, long);
    expect((await ws.run({ lockStaleMs: 60_000, lockWaitMs: 30_000 })).compiled).toBe(true);
    expect(existsSync(ws.lockPath)).toBe(false);
  });

  it('is taken over when it is still held after the longest wait', async () => {
    const ws = workspace();
    mkdirSync(ws.lockPath);
    writeFileSync(join(ws.lockPath, 'owner.json'), JSON.stringify({ pid: process.pid, token: 'slow-run' }));
    expect((await ws.run({ lockWaitMs: 150, lockStaleMs: 600_000 })).compiled).toBe(true);
    expect(ws.compile).toHaveBeenCalledTimes(1);
  });

  it('is asked for again when the system refuses it for a moment, as Windows does while a finished run deletes its lock', async () => {
    const ws = workspace();
    const real = fs.mkdirSync;
    let refusals = 2;
    const spy = vi.spyOn(fs, 'mkdirSync').mockImplementation(((...args: Parameters<typeof fs.mkdirSync>) => {
      if (args[0] === ws.lockPath && refusals-- > 0) throw Object.assign(new Error('EPERM: operation not permitted, mkdir'), { code: 'EPERM' });
      return real(...args);
    }) as typeof fs.mkdirSync);
    try {
      let heldDuring = false;
      await ws.run({}, async () => {
        heldDuring = existsSync(ws.lockPath);
        return ws.produce();
      });
      expect(refusals).toBe(-1);
      expect(heldDuring).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('is not needed: a folder it cannot be created in does not stop the compile', async () => {
    const ws = workspace('nested/out');
    expect((await ws.run()).compiled).toBe(true);
    expect((await ws.run()).compiled).toBe(false);
  });

  it('is left to the run that owns it when it is released late', async () => {
    const ws = workspace();
    const takeover = vi.fn(async () => {
      // While this compile runs, another run decides the lock is abandoned and takes it.
      rmSync(ws.lockPath, { recursive: true, force: true });
      mkdirSync(ws.lockPath);
      writeFileSync(join(ws.lockPath, 'owner.json'), JSON.stringify({ pid: process.pid, token: 'the-new-owner' }));
      return ws.produce();
    });
    await ws.run({}, takeover);
    expect(JSON.parse(readFileSync(join(ws.lockPath, 'owner.json'), 'utf8')).token).toBe('the-new-owner');
  });
});

describe('when the file system refuses for a moment', () => {
  const isStamp = (path: string) => path.endsWith('.fingerprint.json');
  const isTempStamp = (path: string) => path.includes('.fingerprint.json.tmp-');

  it('retries the rename of the new record, and the record is there', async () => {
    const ws = workspace();
    const refusing = failing('renameSync', isTempStamp, 2, 'EPERM');
    await ws.run();
    expect(refusing.refused()).toBe(2);
    expect(readStamp(ws.path('out'))?.fingerprint).toBe(computeFingerprint(ws.config()));
    expect((await ws.run()).compiled).toBe(false);
  });

  it('does not fail a finished compile when the record cannot be written at all', async () => {
    const ws = workspace();
    failing('renameSync', isTempStamp, Infinity, 'EPERM');
    expect(await ws.run()).toEqual({ compiled: true, count: 2 });
    expect(readStamp(ws.path('out'))).toBeUndefined();
    expect(readdirSync(ws.root).filter((n) => n.includes('.tmp-'))).toEqual([]);
    expect((await ws.run()).compiled).toBe(true);
  });

  it('does not fail a finished compile when the temporary record cannot be removed either', async () => {
    const ws = workspace();
    failing('renameSync', isTempStamp, Infinity, 'EPERM');
    failing('rmSync', isTempStamp, Infinity, 'EPERM');
    expect(await ws.run()).toEqual({ compiled: true, count: 2 });
  });

  it('retries the removal of the lock, and the lock is gone', async () => {
    const ws = workspace();
    const refusing = failing('rmSync', (path) => path === ws.lockPath, 2, 'ENOTEMPTY');
    expect(await ws.run()).toEqual({ compiled: true, count: 2 });
    expect(refusing.refused()).toBe(2);
    expect(existsSync(ws.lockPath)).toBe(false);
    expect(readStamp(ws.path('out'))).toBeDefined();
  });

  it('does not fail a finished compile when the lock cannot be removed; the next run takes the leftover over', async () => {
    const ws = workspace();
    failing('rmSync', (path) => path === ws.lockPath, Infinity, 'EPERM');
    expect(await ws.run()).toEqual({ compiled: true, count: 2 });
    expect(readStamp(ws.path('out'))).toBeDefined();
    expect(existsSync(ws.lockPath)).toBe(true);
    spies.splice(0).forEach((spy) => spy.mockRestore());
    // The run that left it is gone by the time the next one starts.
    const dead = spawnSync(process.execPath, ['-e', '0']).pid!;
    writeFileSync(join(ws.lockPath, 'owner.json'), JSON.stringify({ pid: dead, token: 'finished-run' }));
    expect((await ws.run({ force: true, lockWaitMs: 30_000, lockStaleMs: 600_000 })).compiled).toBe(true);
    expect(existsSync(ws.lockPath)).toBe(false);
  });

  it('does not fail when the lock it takes over cannot be deleted after it was moved aside', async () => {
    const ws = workspace();
    const dead = spawnSync(process.execPath, ['-e', '0']).pid!;
    mkdirSync(ws.lockPath);
    writeFileSync(join(ws.lockPath, 'owner.json'), JSON.stringify({ pid: dead, token: 'dead-run' }));
    failing('rmSync', (path) => path.includes('.lock.stale-'), Infinity, 'EBUSY');
    expect((await ws.run({ lockWaitMs: 30_000, lockStaleMs: 600_000 })).compiled).toBe(true);
    expect(existsSync(ws.lockPath)).toBe(false);
  });

  it('retries the removal of the old record before a compile', async () => {
    const ws = workspace();
    await compiled(ws);
    ws.state.versions['@inlang/paraglide-js'] = '2.30.0';
    const refusing = failing('rmSync', isStamp, 2, 'EPERM');
    let during: unknown = 'not looked at';
    ws.compile.mockImplementationOnce(async () => {
      during = readStamp(ws.path('out'));
      return ws.produce();
    });
    await ws.run();
    expect(refusing.refused()).toBe(2);
    expect(during).toBeUndefined();
    expect(readStamp(ws.path('out'))?.fingerprint).toBe(computeFingerprint(ws.config()));
  });

  it('never trusts an old record it could not remove once the compile failed, not even with the catalogs put back', async () => {
    const ws = workspace();
    await compiled(ws);
    const original = readFileSync(ws.path('messages/common/en.json'), 'utf8');
    ws.write('messages/common/en.json', JSON.stringify({ common_hello: 'changed' }));
    failing('rmSync', isStamp, Infinity, 'EPERM');
    ws.compile.mockImplementationOnce(async () => {
      ws.write('out/messages/common_hello.js', 'x'.repeat('// messages/common_hello.js'.length));
      throw new Error('killed halfway');
    });
    await expect(ws.run()).rejects.toThrow('killed halfway');
    spies.splice(0).forEach((spy) => spy.mockRestore());
    ws.write('messages/common/en.json', original);
    expect((await ws.run()).compiled).toBe(true);
    expect(readFileSync(ws.path('out/messages/common_hello.js'), 'utf8')).toBe('// messages/common_hello.js');
  });

  it('empties the old record after a failed compile when it could not be emptied before it either', async () => {
    const ws = workspace();
    await compiled(ws);
    const original = readFileSync(ws.path('messages/common/en.json'), 'utf8');
    ws.write('messages/common/en.json', JSON.stringify({ common_hello: 'changed' }));
    failing('rmSync', isStamp, Infinity, 'EPERM');
    const emptying = failing('writeFileSync', isStamp, 1, 'EPERM');
    ws.compile.mockImplementationOnce(async () => {
      ws.write('out/messages/common_hello.js', 'x'.repeat('// messages/common_hello.js'.length));
      throw new Error('killed halfway');
    });
    await expect(ws.run()).rejects.toThrow('killed halfway');
    expect(emptying.refused()).toBe(1);
    spies.splice(0).forEach((spy) => spy.mockRestore());
    ws.write('messages/common/en.json', original);
    expect((await ws.run()).compiled).toBe(true);
  });

  it('replaces an old record it could not remove when the compile succeeds', async () => {
    const ws = workspace();
    await compiled(ws);
    ws.state.versions['@inlang/paraglide-js'] = '2.30.0';
    failing('rmSync', isStamp, Infinity, 'EPERM');
    expect((await ws.run()).compiled).toBe(true);
    expect(readStamp(ws.path('out'))?.fingerprint).toBe(computeFingerprint(ws.config()));
    expect((await ws.run()).compiled).toBe(false);
  });

  it('does not leave an old record that outlives a compile during which the catalogs changed back', async () => {
    const ws = workspace();
    await compiled(ws);
    const original = readFileSync(ws.path('messages/common/en.json'), 'utf8');
    ws.write('messages/common/en.json', JSON.stringify({ common_hello: 'changed' }));
    failing('rmSync', isStamp, Infinity, 'EPERM');
    ws.compile.mockImplementationOnce(async () => {
      // Compiled from the changed catalog, which is then put back before the compile returns.
      ws.write('out/messages/common_hello.js', 'x'.repeat('// messages/common_hello.js'.length));
      ws.write('messages/common/en.json', original);
      return 2;
    });
    expect((await ws.run()).compiled).toBe(true);
    spies.splice(0).forEach((spy) => spy.mockRestore());
    expect(readStamp(ws.path('out'))).toBeUndefined();
    expect((await ws.run()).compiled).toBe(true);
  });
});

describe('findInstalledVersion', () => {
  const install = (root: string, dir: string, name: string, version: string) => {
    const folder = join(root, dir, 'node_modules', ...name.split('/'));
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'package.json'), JSON.stringify({ name, version }));
  };

  it('finds a package hoisted above the folder, the nearest copy first', () => {
    const root = mkdtempSync(join(tmpdir(), 'orq-i18n-pkg-'));
    roots.push(root);
    const from = join(root, 'packages', 'i18n');
    mkdirSync(from, { recursive: true });
    install(root, '.', '@inlang/sdk', '4.0.4');
    expect(findInstalledVersion('@inlang/sdk', from)).toBe('4.0.4');
    install(root, 'packages/i18n', '@inlang/sdk', '9.9.9');
    expect(findInstalledVersion('@inlang/sdk', from)).toBe('9.9.9');
  });

  it('is undefined for a package that is not installed or whose manifest is unreadable', () => {
    const root = mkdtempSync(join(tmpdir(), 'orq-i18n-pkg-'));
    roots.push(root);
    expect(findInstalledVersion('@inlang/no-such-package', root)).toBeUndefined();
    const folder = join(root, 'node_modules', 'broken');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'package.json'), '{ not json');
    expect(findInstalledVersion('broken', root)).toBeUndefined();
  });
});
