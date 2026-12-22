/** Local-only staging laboratory. Creates its own tiny fixture directory; never opens a deployment root. */
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, statfsSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { latestReleaseSchema, releasesSchema } from '../packages/server/src/updates.ts';

export const STAGING_FEEDS = ['latest.json', 'latest-windows.json', 'latest-linux.json', 'releases.json', 'releases-windows.json', 'releases-linux.json'] as const;
export type StagingFeed = typeof STAGING_FEEDS[number];
export interface StagingCandidate { feeds: Record<StagingFeed, unknown>; packages: Record<string, Uint8Array> }
export interface StagingSession { readonly root: string }
interface Generation { id: string; seal: string; packages: string[] }
const REGISTRY_KIND = 'orqestria-local-release-staging-v1';
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sessions = new WeakMap<StagingSession, Map<string, Generation>>();
const base = resolve(import.meta.dirname, '../.scratch');
const digest = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
function reserve() {
  const fs = statfsSync(base);
  if (fs.bavail * fs.bsize < 15 * 2 ** 30 + 64 * 2 ** 20) throw new Error('Insufficient local staging reserve'); // i18n-ignore local diagnostic
}
function directory(path: string) {
  if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) throw new Error('Staging path is not an owned real directory'); // i18n-ignore local diagnostic
}
function owned(session: StagingSession) {
  const generations = sessions.get(session);
  if (!generations) throw new Error('Unknown local staging session'); // i18n-ignore local diagnostic
  directory(session.root); directory(join(session.root, 'generations'));
  return generations;
}
export function createStagingSession(): StagingSession {
  mkdirSync(base, { recursive: true }); directory(base); reserve();
  const root = mkdtempSync(join(base, 'release-staging-'));
  mkdirSync(join(root, 'generations'));
  const session = Object.freeze({ root }); sessions.set(session, new Map());
  persistSession(session); return session;
}
function syncDirectory(path: string) {
  const fd = openSync(path, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); }
}
function durableWrite(path: string, value: string | Uint8Array) {
  writeFileSync(path, value, { flag: 'wx', mode: 0o600 });
  const fd = openSync(path, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); }
}
function persistSession(session: StagingSession) {
  const records = [...owned(session).values()]; reserve();
  const temporary = join(session.root, `session-next-${randomUUID()}.json`);
  durableWrite(temporary, JSON.stringify({ kind: REGISTRY_KIND, root: session.root, uid: process.getuid?.() ?? null, generations: records }));
  renameSync(temporary, join(session.root, 'session.json')); syncDirectory(session.root);
}
/** Reopens only a helper-created laboratory root in this checkout, never an arbitrary deployment root. */
export function openStagingSession(root: string): StagingSession {
  directory(base);
  if (root !== resolve(root) || dirname(root) !== base || !/^release-staging-[A-Za-z0-9]+$/.test(basename(root))) throw new Error('Not a local staging root'); // i18n-ignore local diagnostic
  directory(root); directory(join(root, 'generations'));
  const metadata = JSON.parse(regularFile(join(root, 'session.json')).toString()) as { kind?: string; root?: string; uid?: number | null; generations?: Generation[] };
  if (metadata.kind !== REGISTRY_KIND || metadata.root !== root || metadata.uid !== (process.getuid?.() ?? null) || !Array.isArray(metadata.generations)) throw new Error('Invalid local staging ownership record'); // i18n-ignore local diagnostic
  const generations = new Map<string, Generation>();
  for (const record of metadata.generations) {
    if (!record || !ID.test(record.id) || generations.has(record.id) || !/^[0-9a-f]{64}$/.test(record.seal) || !Array.isArray(record.packages) || record.packages.length !== 5 || record.packages.some(name => typeof name !== 'string' || name !== basename(name) || name.includes('\\'))) throw new Error('Invalid local staging generation record'); // i18n-ignore local diagnostic
    generations.set(record.id, record);
  }
  const session = Object.freeze({ root }); sessions.set(session, generations); return session;
}
/** A persistent lock inode for the local CLI's operating-system lock; never delete it to unlock. */
export function stagingLockPath(session: StagingSession): string {
  owned(session); const path = join(session.root, '.activation.lock');
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    reserve();
    try { const fd = openSync(path, 'wx', 0o600); closeSync(fd); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  if (!lstatSync(path).isFile()) throw new Error('Invalid staging lock file'); // i18n-ignore local diagnostic
  return path;
}
function candidateSeal(candidate: StagingCandidate): string {
  return digest(JSON.stringify({ feeds: STAGING_FEEDS.map(name => digest(JSON.stringify(candidate.feeds[name]))), packages: Object.keys(candidate.packages).sort().map(name => [name, digest(candidate.packages[name]!)]) }));
}
function validate(candidate: StagingCandidate) {
  const names = Object.keys(candidate.feeds).sort();
  if (JSON.stringify(names) !== JSON.stringify([...STAGING_FEEDS].sort())) throw new Error('Exactly six staging feeds are required'); // i18n-ignore local diagnostic
  const latest = STAGING_FEEDS.slice(0, 3).map(name => latestReleaseSchema.parse(candidate.feeds[name]));
  const [mac, windows, linux] = latest;
  if (!mac?.mac || !windows?.windows || !linux?.linux || latest.some(feed => feed.version !== mac.version || feed.commit !== mac.commit || feed.date !== mac.date)) throw new Error('Mixed staging candidate identity'); // i18n-ignore local diagnostic
  if (!/^[0-9a-f]{7,40}$/.test(mac.commit)) throw new Error('Invalid staging commit'); // i18n-ignore local diagnostic
  if (JSON.stringify(mac.windows) !== JSON.stringify(windows.windows) || JSON.stringify(mac.linux) !== JSON.stringify(linux.linux)) throw new Error('Mixed staging platform metadata'); // i18n-ignore local diagnostic
  const expectedPackages = [
    { file: `Orqestria-${mac.version}.dmg`, url: mac.mac.dmg, hash: undefined },
    ...(['x64', 'arm64'] as const).flatMap(arch => [
      { file: `Orqestria-Setup-${mac.version}-${arch}.exe`, url: windows.windows![arch].installer, hash: windows.windows![arch].sha256 },
      { file: `Orqestria-${mac.version}-${arch}.AppImage`, url: linux.linux![arch].appImage, hash: linux.linux![arch].sha256 },
    ]),
  ];
  if (JSON.stringify(Object.keys(candidate.packages).sort()) !== JSON.stringify(expectedPackages.map(entry => entry.file).sort())) throw new Error('Incomplete staging packages'); // i18n-ignore local diagnostic
  let bytes = 0;
  for (const entry of expectedPackages) {
    const content = candidate.packages[entry.file];
    if (!(content instanceof Uint8Array) || new URL(entry.url).pathname !== `/download/${mac.version}/${entry.file}` || (entry.hash && entry.hash.toLowerCase() !== digest(content))) throw new Error('Staging package identity or hash mismatch'); // i18n-ignore local diagnostic
    bytes += content.length;
  }
  if (bytes > 1024 * 1024 || Buffer.byteLength(JSON.stringify(candidate.feeds), 'utf8') > 1024 * 1024) throw new Error('This staging helper accepts only tiny local fixtures'); // i18n-ignore local diagnostic
  for (let index = 0; index < 3; index++) {
    const feed = latest[index]!;
    const history = releasesSchema.parse(candidate.feeds[STAGING_FEEDS[index + 3]!]);
    const matching = history.filter(entry => entry.version === mac.version);
    const entry = matching[0];
    const winLinks = feed.windows && { x64: feed.windows.x64.installer, arm64: feed.windows.arm64.installer };
    const linuxLinks = feed.linux && { x64: feed.linux.x64.appImage, arm64: feed.linux.arm64.appImage };
    if (matching.length !== 1 || !entry || entry.date !== feed.date || entry.download !== feed.download || JSON.stringify(entry.windows) !== JSON.stringify(winLinks) || JSON.stringify(entry.linux) !== JSON.stringify(linuxLinks)) throw new Error('Incomplete or mixed staging history'); // i18n-ignore local diagnostic
  }
  if (mac.download !== mac.mac.dmg || windows.download !== windows.windows.x64.installer || linux.download !== linux.linux.x64.appImage) throw new Error('Mixed staging download'); // i18n-ignore local diagnostic
}
function regularFile(path: string): Buffer {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw new Error('Invalid staging file'); // i18n-ignore local diagnostic
  return readFileSync(path);
}
function validateGeneration(session: StagingSession, generation: Generation) {
  const root = join(session.root, 'generations', generation.id);
  directory(root); directory(join(root, 'updates')); directory(join(root, 'packages'));
  const candidate: StagingCandidate = {
    feeds: Object.fromEntries(STAGING_FEEDS.map(name => [name, JSON.parse(regularFile(join(root, 'updates', name)).toString())])) as Record<StagingFeed, unknown>,
    packages: Object.fromEntries(generation.packages.map(name => [name, regularFile(join(root, 'packages', name))])),
  };
  validate(candidate);
  if (candidateSeal(candidate) !== generation.seal) throw new Error('Staged content changed'); // i18n-ignore local diagnostic
}
export function stageCandidate(session: StagingSession, candidate: StagingCandidate): string {
  const generations = owned(session); validate(candidate); reserve();
  const id = randomUUID(); const root = join(session.root, 'generations', id);
  mkdirSync(root); mkdirSync(join(root, 'updates')); mkdirSync(join(root, 'packages'));
  for (const name of STAGING_FEEDS) durableWrite(join(root, 'updates', name), JSON.stringify(candidate.feeds[name]));
  for (const [name, bytes] of Object.entries(candidate.packages)) durableWrite(join(root, 'packages', name), bytes);
  syncDirectory(join(root, 'updates')); syncDirectory(join(root, 'packages')); syncDirectory(root); syncDirectory(join(session.root, 'generations'));
  generations.set(id, { id, seal: candidateSeal(candidate), packages: Object.keys(candidate.packages) });
  persistSession(session); return id;
}
export function currentGeneration(session: StagingSession): string | null {
  const generations = owned(session); const pointer = join(session.root, 'feed-current');
  const stat = lstatSync(pointer, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isSymbolicLink()) throw new Error('Staging pointer is not a symlink'); // i18n-ignore local diagnostic
  const target = readlinkSync(pointer);
  const id = target.split('/')[1];
  if (!id || target !== `generations/${id}` || !generations.has(id)) throw new Error('Unknown active staging generation'); // i18n-ignore local diagnostic
  directory(join(session.root, 'generations', id));
  validateGeneration(session, generations.get(id)!);
  return id;
}
export function activateCandidate(session: StagingSession, id: string, expected: string | null, checkpoint?: (point: 'before-pointer' | 'after-pointer') => void): 'activated' | 'already-current' {
  const generations = owned(session);
  const generation = generations.get(id);
  if (!generation) throw new Error('Unknown staged generation'); // i18n-ignore local diagnostic
  validateGeneration(session, generation);
  const current = currentGeneration(session);
  if (current === id) return 'already-current';
  if (current !== expected) throw new Error('Staging state changed; inspect before retry'); // i18n-ignore local diagnostic
  reserve();
  const temporary = join(session.root, `feed-next-${randomUUID()}`);
  symlinkSync(`generations/${id}`, temporary, 'dir');
  checkpoint?.('before-pointer');
  renameSync(temporary, join(session.root, 'feed-current')); syncDirectory(session.root);
  checkpoint?.('after-pointer');
  return 'activated';
}
export function readStagingFeed(session: StagingSession, pathname: string): Buffer | null {
  const name = STAGING_FEEDS.find(name => pathname === `/updates/${name}`);
  const id = currentGeneration(session);
  if (!name || !id) return null;
  directory(join(session.root, 'generations', id, 'updates'));
  return regularFile(join(session.root, 'generations', id, 'updates', name));
}

/** Produces a concrete, loopback-only config in this session. It never starts or reloads Caddy. */
export function writeStagingCaddyfile(session: StagingSession, port: number): string {
  owned(session); reserve();
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid local staging port'); // i18n-ignore local diagnostic
  const template = readFileSync(resolve(import.meta.dirname, '../deploy/orqestria-web/Caddyfile.staging'), 'utf8');
  const config = template.replace('{$ORQESTRIA_STAGING_PORT:8137}', String(port))
    .replace('"{$ORQESTRIA_STAGING_ROOT}/feed-current"', JSON.stringify(join(session.root, 'feed-current')));
  const path = join(session.root, 'Caddyfile.staging');
  writeFileSync(path, config, { flag: 'wx' });
  return path;
}
