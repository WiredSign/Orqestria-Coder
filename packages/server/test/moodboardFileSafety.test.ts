import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as io from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { openDatabase, type Db } from '../src/db.ts';
import { EventStore } from '../src/events.ts';
import { KnowledgeStore } from '../src/knowledge.ts';
import { AttachmentStore } from '../src/attachments.ts';
import { ProjectRegistry } from '../src/projects.ts';
import type { RuntimeConfig } from '../src/config.ts';
import { MoodboardStore } from '../src/moodboard/store.ts';
vi.mock('node:fs/promises', async (load) => {
  const actual = await load<typeof import('node:fs/promises')>();
  return { ...actual, writeFile: vi.fn(actual.writeFile), open: vi.fn(actual.open), lstat: vi.fn(actual.lstat) };
});
const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
const databases: Db[] = [];
afterEach(() => {
  vi.mocked(io.writeFile).mockImplementation(actual.writeFile);
  vi.mocked(io.open).mockImplementation(actual.open);
  vi.mocked(io.lstat).mockImplementation(actual.lstat);
  for (const db of databases.splice(0)) db.close();
});
const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'orqestria-moodboard-safety-'));
  const db = openDatabase(':memory:'); databases.push(db);
  db.prepare("INSERT INTO projects(id,name,repo_path,default_branch,priority,settings,status,created_at,updated_at) VALUES('p','p',?,'main',0,'{}','active','2026-10-26','2026-10-26')").run(join(root, 'repo'));
  const events = new EventStore(db), knowledge = new KnowledgeStore(db, events);
  const attachments = new AttachmentStore({ db, events, projects: new ProjectRegistry(db, events, {} as RuntimeConfig), root: join(root, 'attachments') });
  const store = new MoodboardStore({ db, events, knowledge, attachments, root: join(root, 'design') });
  return { root, db, attachments, store };
}
it.each(['write failure', 'revoked authority'])('reserves exact draft ownership before writing and preserves it after %s', async (failure) => {
  const { root, db, store } = fixture();
  const cwd = join(root, 'worktree'); mkdirSync(cwd);
  let directory = '', ownedBeforeWrite = false, written = false;
  vi.mocked(io.writeFile).mockImplementation(async (path, data, options) => {
    if (String(path).includes('/.orqestria/design-edit/') && String(path).endsWith('/design.md')) {
      directory = dirname(String(path));
      ownedBeforeWrite = !!db.prepare('SELECT id FROM moodboard_working_copies WHERE directory=? AND project_id=? AND actor=? AND scope_id=?')
        .get(directory, 'p', 'agent:designer', 'scope');
      await actual.writeFile(path, '# Preserved incomplete draft', options);
      written = true;
      if (failure === 'write failure') throw new Error('fixture write failed');
      return;
    }
    return actual.writeFile(path, data, options);
  });
  await expect(store.createWorkingCopy('p', {
    cwd, scopeId: 'scope', expectedVersion: 0, requestId: 'allocate',
    assertCurrent: () => { if (written && failure === 'revoked authority') throw new Error('fixture authority revoked'); },
  }, 'agent:designer')).rejects.toThrow(failure === 'write failure' ? 'fixture write failed' : 'fixture authority revoked');
  expect(ownedBeforeWrite).toBe(true);
  expect(db.prepare('SELECT directory FROM moodboard_working_copies WHERE directory=?').get(directory)).toEqual({ directory });
  expect(readFileSync(join(directory, 'design.md'), 'utf8')).toBe('# Preserved incomplete draft');
  expect(db.prepare("SELECT id FROM moodboard_working_copies WHERE project_id='p'").all()).toHaveLength(1);
  expect(db.prepare("SELECT request_id FROM moodboard_requests WHERE operation='working.create'").all()).toHaveLength(0);
});
it('copies a shared image once while retaining both reference identities', async () => {
  const { root, store, attachments } = fixture();
  const attachment = await attachments.upload('p', { name: 'shared.png', mime: '', bytes: PNG }, 'human');
  const references = ['Layout', 'Typography'].map((title) => store.addReference('p', {
    title, attachmentId: attachment.id, requestId: title,
  }, 'human'));
  store.saveDesign('p', { content: '# Shared sample', expectedVersion: 0, requestId: 'save', reason: 'Two design observations', referenceIds: references.map((reference) => reference.id) }, 'human', true);
  const cwd = join(root, 'worktree'); mkdirSync(cwd);
  const copy = await store.createWorkingCopy('p', { cwd, scopeId: 'scope', expectedVersion: 1, requestId: 'allocate' }, 'agent:designer');
  expect(copy.images.map((image) => image.referenceId)).toEqual(references.map((reference) => reference.id));
  expect(new Set(copy.images.map((image) => image.path)).size).toBe(1);
  expect(readFileSync(copy.images[0]!.path)).toEqual(PNG);
  const imported = await store.importWorkingCopy('p', copy.id, { scopeId: 'scope', requestId: 'import', reason: 'Preserve both observations' }, 'agent:designer');
  expect(store.snapshot('p').proposals.find((proposal) => proposal.id === imported.proposal!.id)?.referenceIds).toEqual(references.map((reference) => reference.id));
});
it.each([
  '![outside][ref]\n\n[ref]: ../../fixture.png',
  '![outside][]\n\n[outside]: ../../fixture.png',
  '![outside]\n\n[outside]: ../../fixture.png',
  '<img src="../../fixture.png">',
  String.fromCharCode(92, 92) + '<img src="../../fixture.png">',
  '<input type="image" src="../../fixture.png">',
  '<video poster="../../fixture.png"></video>',
])('rejects unsupported image syntax before accepting design: %s', (content) => {
  const { store } = fixture();
  expect(() => store.saveDesign('p', { content, expectedVersion: 0, requestId: 'bad-image', reason: 'Test file boundary' }, 'human', true)).toThrow();
  expect(store.snapshot('p').design).toBeNull();
});
it('keeps Markdown-looking reference notes literal in accepted design', () => {
  const { store } = fixture();
  const reference = store.addReference('p', { title: 'Source', sourceUrl: 'https://example.com/design', note: '![outside](../../fixture.png)\n<img src="../../fixture.png">', requestId: 'reference' }, 'human', { human: true });
  const result = store.saveDesign('p', { content: '# Accepted', referenceIds: [reference.id], expectedVersion: 0, requestId: 'save', reason: 'Keep notes as text' }, 'human', true);
  expect(result.revision?.content).not.toContain('![outside](../../fixture.png)');
  expect(result.revision?.content).not.toContain('<img');
  expect(result.revision?.content).toContain('outside');
});
it('publishes complete projection files even when two first-time bundles overlap', async () => {
  const { root, store, attachments } = fixture();
  const bytes = Buffer.concat([PNG, Buffer.alloc(1024 * 1024, 7)]);
  const attachment = await attachments.upload('p', { name: 'large.png', mime: '', bytes }, 'human');
  const reference = store.addReference('p', { title: 'Large sample', attachmentId: attachment.id, requestId: 'image' }, 'human');
  store.saveDesign('p', { content: '# Approved', referenceIds: [reference.id], expectedVersion: 0, requestId: 'save', reason: 'Project file test' }, 'human', true);
  let release!: () => void, started!: () => void;
  const blocked = new Promise<void>((resolve) => { started = resolve; });
  const resume = new Promise<void>((resolve) => { release = resolve; });
  let intercepted = false;
  vi.mocked(io.writeFile).mockImplementation(async (path, data, options) => {
    if (!intercepted && String(path).includes('/design/') && Buffer.isBuffer(data) && data.length === bytes.length) {
      intercepted = true;
      const fd = await actual.open(String(path), 'wx', 0o400);
      try { await fd.write(data.subarray(0, 8)); started(); await resume; await fd.writeFile(data.subarray(8)); }
      finally { await fd.close(); }
      return;
    }
    return actual.writeFile(path, data, options);
  });
  const first = store.bundle('p');
  await blocked;
  const second = await store.bundle('p').then((bundle) => ({ ok: true as const, bundle }), (error: unknown) => ({ ok: false as const, error }));
  release();
  const original = await first;
  expect(second.ok).toBe(true);
  if (second.ok) expect(readFileSync(second.bundle.images[0]!.path)).toEqual(bytes);
  expect(readFileSync(original.images[0]!.path)).toEqual(bytes);
  expect(original.markdownPath).toContain(join(root, 'design'));
});
it('refuses an opened external inode when an image parent is swapped only during open', async () => {
  const { root, store } = fixture();
  const cwd = join(root, 'worktree'); mkdirSync(cwd);
  const working = await store.createWorkingCopy('p', { cwd, scopeId: 'scope', expectedVersion: 0 }, 'agent:designer');
  writeFileSync(join(working.dir, 'images', 'swap.png'), PNG);
  const outside = join(root, 'outside-fixture'); mkdirSync(outside);
  writeFileSync(join(outside, 'swap.png'), Buffer.concat([PNG, Buffer.from('fixture-only-private-bytes')]));
  let swapped = false;
  vi.mocked(io.open).mockImplementation(async (path, flags, mode) => {
    if (!swapped && String(path) === join(working.dir, 'images', 'swap.png')) {
      swapped = true;
      const images = join(working.dir, 'images'), saved = join(working.dir, 'held-images');
      await actual.rename(images, saved); await actual.symlink(outside, images);
      try { return await actual.open(path, flags, mode); }
      finally { await actual.unlink(images); await actual.rename(saved, images); }
    }
    return actual.open(path, flags, mode);
  });
  await expect(store.importImageFromWorkingCopy('p', working.id, { scopeId: 'scope', path: 'images/swap.png', requestId: 'swap-image', title: 'Swapped sample', reason: 'Boundary test' }, 'agent:designer')).rejects.toThrow();
  expect(swapped).toBe(true);
  expect(store.snapshot('p').references).toHaveLength(0);
});

it('binds the opened inode to the restored path even if the pre-open stat was also swapped', async () => {
  const { root, store } = fixture();
  const cwd = join(root, 'worktree'); mkdirSync(cwd);
  const working = await store.createWorkingCopy('p', { cwd, scopeId: 'scope', expectedVersion: 0 }, 'agent:designer');
  const images = join(working.dir, 'images'), target = join(images, 'swap.png'), saved = join(working.dir, 'held-images');
  writeFileSync(target, PNG);
  const outside = join(root, 'outside-fixture'); mkdirSync(outside);
  writeFileSync(join(outside, 'swap.png'), Buffer.concat([PNG, Buffer.from('fixture-only-private-bytes')]));
  let swapped = false, restored = false;
  vi.mocked(io.lstat).mockImplementation((async (path, options) => {
    if (!swapped && String(path) === target && options && typeof options === 'object' && options.bigint) {
      swapped = true;
      await actual.rename(images, saved); await actual.symlink(outside, images);
    }
    return actual.lstat(path, options);
  }) as typeof io.lstat);
  vi.mocked(io.open).mockImplementation(async (path, flags, mode) => {
    const fd = await actual.open(path, flags, mode);
    if (swapped && !restored && String(path) === target) {
      await actual.unlink(images); await actual.rename(saved, images); restored = true;
    }
    return fd;
  });
  await expect(store.importImageFromWorkingCopy('p', working.id, { scopeId: 'scope', path: 'images/swap.png', requestId: 'swapped-stat', title: 'Swapped sample', reason: 'Boundary test' }, 'agent:designer')).rejects.toThrow();
  expect(restored).toBe(true);
  expect(store.snapshot('p').references).toHaveLength(0);
});
it('supports an inline image with an angle-bracket destination and preserves literal notes', async () => {
  const { store, attachments } = fixture();
  const attachment = await attachments.upload('p', { name: 'image.png', mime: '', bytes: PNG }, 'human');
  const reference = store.addReference('p', { title: 'Screen <draft>', attachmentId: attachment.id, note: 'Keep [this] spacing.', requestId: 'reference' }, 'human');
  const content = `# Guide\n\n![Screen](<images/${attachment.id}.png>)`;
  const saved = store.saveDesign('p', { content, expectedVersion: 0, requestId: 'save', reason: 'Inline image syntax', referenceIds: [reference.id] }, 'human', true);
  expect(saved.revision?.content).toContain(content);
  expect((await store.bundle('p')).images).toHaveLength(1);
});
