import { createHash } from 'node:crypto';
import { basename, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ root: '', release: '', failure: '' as '' | 'after-upload' | 'during-activation', calls: [] as string[][] }));
vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }));
// The real one would clean this checkout's own release folder.
const pruneLocalReleases = vi.hoisted(() => vi.fn((_dir: string, _published: string, _keep: number): string[] => []));
vi.mock('../../../scripts/localReleases.ts', () => ({ pruneLocalReleases }));
// The real one clones and pushes the public repository (packages/server/test/publicSource.test.ts).
const publicSource = vi.hoisted(() => ({ prepare: vi.fn(), push: vi.fn() }));
vi.mock('../../../scripts/publicSource.ts', () => ({ preparePublicSource: publicSource.prepare }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  const map = (path: unknown) => typeof path === 'string' && state.release && path.startsWith(state.release) ? state.root + '/release' + path.slice(state.release.length) : path;
  return { ...fs,
    readFileSync: (...args: any[]) => (fs.readFileSync as any)(map(args[0]), ...args.slice(1)),
    readdirSync: (...args: any[]) => (fs.readdirSync as any)(map(args[0]), ...args.slice(1)),
    lstatSync: (...args: any[]) => (fs.lstatSync as any)(map(args[0]), ...args.slice(1)),
    statSync: (...args: any[]) => (fs.statSync as any)(map(args[0]), ...args.slice(1)),
  };
});
import { execFileSync } from 'node:child_process';
const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
const version = '0.5.700';
const commit = 'abc1234';
const sourceFile = `Orqestria-${version}-source.tar.gz`;
const previous = '0.5.699';
const platforms = ['windows', 'linux'] as const;
const feeds = ['latest.json', 'latest-windows.json', 'latest-linux.json'];
const oldArgv = process.argv;
const hash = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
const write = (path: string, value: unknown) => fs.writeFileSync(path, JSON.stringify(value));
const versions = () => feeds.map(file => JSON.parse(fs.readFileSync(join(state.root, 'remote/updates', file), 'utf8')).version);
const manifestPath = (platform: string) => join(state.root, 'release', `${platform}-manifest.json`);
const run = () => import('../../../scripts/publish.ts');

beforeEach(() => {
  vi.resetModules(); pruneLocalReleases.mockClear();
  publicSource.push.mockReset(); publicSource.prepare.mockReset().mockResolvedValue(publicSource.push);
  state.root = fs.mkdtempSync(join(tmpdir(), 'orqestria-combined-publish-'));
  state.release = resolve(import.meta.dirname, '../../../release', version);
  state.calls = []; state.failure = '';
  fs.mkdirSync(join(state.root, 'release'), { recursive: true });
  fs.mkdirSync(join(state.root, 'remote/updates'), { recursive: true });
  write(join(state.root, 'release/source.json'), { source: 'origin/main', commit, date: '2026-12-07' });
  const source = 'fictitious corresponding source';
  const receipt = { version, commit: commit.padEnd(40, '0'), file: sourceFile, sha256: hash(source) };
  fs.writeFileSync(join(state.root, 'release', sourceFile), source);
  write(join(state.root, 'release/source-receipt.json'), receipt);
  write(join(state.root, 'release/source-review.json'), { ...receipt, publicFiles: true, thirdParty: true, branding: true });
  fs.writeFileSync(join(state.root, 'release', `Orqestria-${version}.dmg`), 'fictitious Mac package');
  for (const platform of platforms) {
    const entries = Object.fromEntries(['x64', 'arm64'].map(arch => {
      const file = platform === 'windows' ? `Orqestria-Setup-${version}-${arch}.exe` : `Orqestria-${version}-${arch}.AppImage`;
      const bytes = `fictitious ${platform} ${arch} package`;
      fs.writeFileSync(join(state.root, 'release', file), bytes);
      return [arch, { file, sha256: hash(bytes), ...(platform === 'windows' ? { runtimeSha256: hash('runtime'), rootfsSha256: hash(arch) } : {}) }];
    }));
    write(manifestPath(platform), { version, commit, [platform]: entries });
  }
  const oldFeed = { version: previous, commit: 'def5678', date: '2026-12-06', notes: { en: 'https://example.test/en', hu: 'https://example.test/hu', de: 'https://example.test/de' }, download: 'https://example.test/old.dmg' };
  for (const feed of feeds) write(join(state.root, 'remote/updates', feed), oldFeed);
  process.argv = [oldArgv[0]!, 'local-mocked-publisher', version];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => ({ status: 200, ok: true, json: async () => {
    const path = join(state.root, 'remote/updates', new URL(url).pathname.split('/').at(-1)!);
    return fs.existsSync(path) ? JSON.parse(fs.readFileSync(path, 'utf8')) : [];
  } })));
  vi.mocked(execFileSync).mockImplementation(((command: string, args: string[]) => {
    if (command === 'node') return `Orqestria ${version} (${commit}) (Node v24.11.1)`;
    if (command !== 'rsync') throw new Error(`unexpected external command ${command}`);
    state.calls.push(args);
    if (args.includes('--list-only')) return `${previous}\n`;
    const source = args.at(-2)!; const destination = args.at(-1)!;
    if (destination === `orqestria-publisher:${version}/`) {
      const excluded = args.filter((_, i) => args[i - 1] === '--exclude');
      fs.cpSync(join(state.root, 'release'), join(state.root, 'remote', version), {
        recursive: true, filter: path => !excluded.includes(basename(path)),
      });
    } else if (destination === 'orqestria-publisher:notes-none/' && state.failure === 'after-upload') {
      throw new Error('injected stop after package upload');
    } else if (destination === 'orqestria-publisher:updates/') {
      let copied = 0;
      for (const name of fs.readdirSync(source).sort()) {
        const target = join(state.root, 'remote/updates', name);
        fs.copyFileSync(join(source, name), `${target}.tmp`);
        fs.renameSync(`${target}.tmp`, target);
        if (++copied === 1 && state.failure === 'during-activation') throw new Error('injected stop during per-file activation');
      }
    }
    return '';
  }) as typeof execFileSync);
});
afterEach(() => {
  write(join(state.root, 'observation.json'), { failure: state.failure, versions: versions(), transportCalls: state.calls });
  console.info('Retained local-only publication fixture:', state.root);
  process.argv = oldArgv; vi.unstubAllGlobals(); vi.restoreAllMocks();
});

describe('combined release preparation with local-only publisher transport', { timeout: 30_000 }, () => {
  it('prepares matching Mac, Windows and Linux version/commit and all six feeds', async () => {
    await run(); expect(versions()).toEqual([version, version, version]);
    expect(pruneLocalReleases).toHaveBeenCalledExactlyOnceWith(resolve(import.meta.dirname, '../../../release'), version, 5);
    expect(publicSource.prepare).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ version }));
    expect(publicSource.push).toHaveBeenCalledOnce();
    const uploaded = fs.readdirSync(join(state.root, 'remote', version));
    expect(uploaded).toContain(sourceFile);
    expect(uploaded).not.toContain('source-review.json');
    expect(uploaded).not.toContain('source-receipt.json');
    expect(fs.readdirSync(join(state.root, 'remote/updates')).sort()).toEqual([...feeds, 'releases.json', 'releases-windows.json', 'releases-linux.json'].sort());
  });
  it('refuses changed source before transport', async () => {
    fs.writeFileSync(join(state.root, 'release', sourceFile), 'changed source');
    await expect(run()).rejects.toThrow(/source/);
    expect(state.calls).toEqual([]);
  });
  it.each(['publicFiles', 'thirdParty', 'branding'])('requires %s review before transport', async field => {
    const path = join(state.root, 'release/source-review.json');
    write(path, { ...JSON.parse(fs.readFileSync(path, 'utf8')), [field]: false });
    await expect(run()).rejects.toThrow(/source/);
    expect(state.calls).toEqual([]);
  });
  it.each(platforms)('rejects a missing %s manifest before transport', async platform => {
    fs.renameSync(manifestPath(platform), `${manifestPath(platform)}.retained`);
    await expect(run()).rejects.toThrow(/manifest/); expect(state.calls).toEqual([]);
  });
  it.each(platforms)('rejects a %s manifest from another version before transport', async platform => {
    const raw = JSON.parse(fs.readFileSync(manifestPath(platform), 'utf8')); raw.version = previous; write(manifestPath(platform), raw);
    await expect(run()).rejects.toThrow(/manifest/); expect(state.calls).toEqual([]);
  });
  it.each(platforms)('rejects a %s manifest from another commit before transport', async platform => {
    const raw = JSON.parse(fs.readFileSync(manifestPath(platform), 'utf8')); raw.commit = 'bad1234'; write(manifestPath(platform), raw);
    await expect(run()).rejects.toThrow(/manifest/); expect(state.calls).toEqual([]);
  });
  it.each(platforms)('rejects altered %s package bytes before transport', async platform => {
    const raw = JSON.parse(fs.readFileSync(manifestPath(platform), 'utf8'));
    fs.writeFileSync(join(state.root, 'release', raw[platform].x64.file), 'changed package');
    await expect(run()).rejects.toThrow(/hash/); expect(state.calls).toEqual([]);
  });
  it.each(platforms)('rejects malformed %s JSON before transport', async platform => {
    fs.writeFileSync(manifestPath(platform), '{');
    await expect(run()).rejects.toThrow(/manifest/); expect(state.calls).toEqual([]);
  });
  it.each(platforms)('rejects a wrong-version %s artifact filename before transport', async platform => {
    const raw = JSON.parse(fs.readFileSync(manifestPath(platform), 'utf8'));
    const prior = raw[platform].x64.file;
    raw[platform].x64.file = prior.replace(version, previous);
    fs.renameSync(join(state.root, 'release', prior), join(state.root, 'release', raw[platform].x64.file)); write(manifestPath(platform), raw);
    await expect(run()).rejects.toThrow(/manifest/); expect(state.calls).toEqual([]);
  });
  it('rejects a common release that has notes but no Mac package', async () => {
    fs.renameSync(join(state.root, 'release', `Orqestria-${version}.dmg`), join(state.root, 'retained-mac.dmg'));
    fs.mkdirSync(join(state.root, 'release/notes')); fs.writeFileSync(join(state.root, 'release/notes/en.html'), 'fictitious notes');
    await expect(run()).rejects.toThrow(/Mac package/); expect(state.calls).toEqual([]);
  });
  it('rejects an ambiguous Mac candidate containing another version DMG', async () => {
    fs.writeFileSync(join(state.root, 'release', `Orqestria-${previous}.dmg`), 'retained older package');
    await expect(run()).rejects.toThrow(/Mac package/); expect(state.calls).toEqual([]);
  });
  it('rejects conflicting completion modes before transport', async () => {
    process.argv.push('--windows-only', '--linux-only');
    await expect(run()).rejects.toThrow('choose only one'); expect(state.calls).toEqual([]);
  });
  it('still refuses an internal branch build before transport', async () => {
    write(join(state.root, 'release/source.json'), { source: 'head', commit, date: '2026-12-07' });
    await expect(run()).rejects.toThrow('origin/main'); expect(state.calls).toEqual([]);
  });
  it.each(platforms)('preserves explicit %s-only completion without requiring the other platform manifest', async platform => {
    const other = platform === 'windows' ? 'linux' : 'windows';
    fs.renameSync(manifestPath(other), `${manifestPath(other)}.retained`);
    process.argv.push(`--${platform}-only`);
    const initialFetch = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url.endsWith('/latest.json')
      ? { status: 200, ok: true, json: async () => ({ version, commit }) }
      : initialFetch(url)));
    vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('test observed successful completion exit'); });
    write(join(state.root, 'remote/updates/latest.json'), { version });
    await expect(run()).rejects.toThrow('test observed successful completion exit');
    expect(versions()).toEqual(platform === 'windows' ? [version, version, previous] : [version, previous, version]);
  });
  it('sends nothing out when the public repository conflicts with the release', async () => {
    publicSource.prepare.mockRejectedValue(new Error('changed in public too'));
    await expect(run()).rejects.toThrow('changed in public too');
    expect(state.calls).toEqual([]); expect(versions()).toEqual([previous, previous, previous]);
  });
  it('keeps the release and ends with an error when only the public push fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    publicSource.push.mockImplementation(() => { throw new Error('push refused'); });
    try {
      await run();
      expect(process.exitCode).toBe(1);
    } finally { process.exitCode = undefined; }
    expect(versions()).toEqual([version, version, version]);
    expect(error).toHaveBeenCalledWith(expect.stringContaining(`${version} --public-source-only`));
  });
  it('repeats only the public push for the release the feed offers', async () => {
    process.argv.push('--public-source-only');
    vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('completed'); });
    await expect(run()).rejects.toThrow(`offers ${previous}`); expect(publicSource.prepare).not.toHaveBeenCalled();
    write(join(state.root, 'remote/updates/latest.json'), { version, commit }); vi.resetModules();
    await expect(run()).rejects.toThrow('completed');
    expect(publicSource.push).toHaveBeenCalledOnce(); expect(state.calls).toEqual([]);
  });
  it('keeps every old feed if interrupted after package upload', async () => {
    state.failure = 'after-upload'; await expect(run()).rejects.toThrow('injected stop after package upload');
    expect(publicSource.push).not.toHaveBeenCalled();
    expect(pruneLocalReleases).not.toHaveBeenCalled();
    expect(versions()).toEqual([previous, previous, previous]); expect(fs.existsSync(join(state.root, 'remote', version, `Orqestria-${version}.dmg`))).toBe(true);
  });
  it('demonstrates mixed versions when per-file feed activation is interrupted', async () => {
    state.failure = 'during-activation'; await expect(run()).rejects.toThrow('injected stop during per-file activation');
    expect(new Set(versions())).toEqual(new Set([previous, version]));
    // Do not blindly retry an uncertain effect: the already advanced channel makes the normal publisher refuse the same version.
    state.failure = ''; state.calls = []; vi.resetModules();
    await expect(run()).rejects.toThrow('not newer'); expect(state.calls).toEqual([]);
  });
});
