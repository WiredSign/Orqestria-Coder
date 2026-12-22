import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AttachmentStore } from '../src/attachments.ts';
import { openDatabase, type Db } from '../src/db.ts';
import { EventStore } from '../src/events.ts';
import { KnowledgeStore } from '../src/knowledge.ts';
import { imageRelativePath, type DesignUserAuthorization } from '../src/moodboard/types.ts';
import { MoodboardStore } from '../src/moodboard/store.ts';
import { ProjectRegistry } from '../src/projects.ts';
import type { RuntimeConfig } from '../src/config.ts';

const databases: Db[] = [];
afterEach(() => { for (const db of databases.splice(0)) if (db.isOpen) db.close(); });
function setup(disk = false) {
  const root = mkdtempSync(join(tmpdir(), 'orqestria-moodboard-store-'));
  const databasePath = disk ? join(root, 'runtime.sqlite') : ':memory:';
  const db = openDatabase(databasePath); databases.push(db);
  const events = new EventStore(db);
  const projects = new ProjectRegistry(db, events, {} as RuntimeConfig);
  for (const id of ['project-one', 'project-two']) {
    db.prepare("INSERT INTO projects (id,name,repo_path,default_branch,priority,settings,status,created_at,updated_at) VALUES (?,?,?,'main',0,'{}','active',?,?)")
      .run(id, id, join(root, id), '2026-10-26T00:00:00Z', '2026-10-26T00:00:00Z');
  }
  const knowledge = new KnowledgeStore(db, events);
  const attachments = new AttachmentStore({ db, events, projects, root: join(root, 'attachments') });
  const store = new MoodboardStore({ db, events, knowledge, attachments, root: join(root, 'design') });
  return { db, root, databasePath, events, knowledge, attachments, store };
}

describe('project moodboard storage', () => {
  it('keeps the first agent design pending instead of making it approved direction', () => {
    const { store, knowledge } = setup();
    store.saveDesign('project-one', { content: '# Calm visual style', expectedVersion: 0, requestId: 'draft-1', reason: 'Proposed from supplied references' }, 'agent:designer');
    const snapshot = store.snapshot('project-one');
    expect(snapshot.proposals).toHaveLength(1);
    expect(snapshot.design).toBeNull();
    expect(knowledge.list('project-one')[0]).toMatchObject({ canonicalKey: 'project:design', status: 'draft', currentVersion: 0, humanProtected: true });
  });
});

const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
async function imageFixture() {
  const fixture = setup();
  const attachment = await fixture.attachments.upload('project-one', { name: 'design.png', mime: 'image/png', bytes: PNG }, 'human');
  const reference = fixture.store.addReference('project-one', { title: 'Quiet layout', attachmentId: attachment.id, note: 'Keep the spacing', state: 'liked', requestId: 'reference' }, 'human', { human: true });
  return { ...fixture, attachment, reference };
}
function save(store: MoodboardStore, content: string, expectedVersion: number, referenceIds: string[] = []) {
  return store.saveDesign('project-one', { content, expectedVersion, referenceIds, requestId: `save-${expectedVersion}`, reason: 'Human design decision' }, 'human', true);
}

describe('design provenance and authority', () => {
  it('rejects foreign images, documents disguised as images and private source URLs', async () => {
    const { store, attachments } = setup();
    const foreign = await attachments.upload('project-two', { name: 'foreign.png', mime: '', bytes: PNG }, 'human');
    const text = await attachments.upload('project-one', { name: 'fake.png', mime: 'image/png', bytes: Buffer.from('not an image') }, 'human');
    expect(() => store.addReference('project-one', { title: 'Foreign', attachmentId: foreign.id, requestId: 'foreign' }, 'human')).toThrow();
    expect(() => store.addReference('project-one', { title: 'Text', attachmentId: text.id, requestId: 'text' }, 'human')).toThrow();
    expect(() => store.addReference('project-one', { title: 'Private', sourceUrl: 'https://127.0.0.1/private', requestId: 'private' }, 'human')).toThrow();
  });

  it('lets agents add candidates but prevents selecting or taking over human references', async () => {
    const { store, reference } = await imageFixture();
    expect(() => store.updateReference('project-one', reference.id, { expectedVersion: 1, requestId: 'agent-edit', note: 'Agent edit' }, 'agent:designer')).toThrow();
    expect(() => store.addReference('project-one', { title: 'Autoapprove', sourceUrl: 'https://example.com/design', state: 'approved-design', requestId: 'agent-approved' }, 'agent:designer')).toThrow();
    const candidate = store.addReference('project-one', { title: 'Candidate', sourceUrl: 'https://example.com/design', requestId: 'candidate' }, 'agent:designer');
    expect(candidate.state).toBe('candidate');
    expect(() => store.updateReference('project-one', candidate.id, { expectedVersion: 1, requestId: 'agent-like', state: 'liked' }, 'agent:designer')).toThrow();
  });

  it('deduplicates identical mutations and rejects a reused request ID with different content', async () => {
    const { store, attachment } = await imageFixture();
    const input = { title: 'Second reference', attachmentId: attachment.id, requestId: 'second' };
    const first = store.addReference('project-one', input, 'human');
    expect(store.addReference('project-one', input, 'human')).toEqual(first);
    expect(() => store.addReference('project-one', { ...input, title: 'Changed' }, 'human')).toThrow();
    expect(store.snapshot('project-one').references).toHaveLength(2);
    const saved = save(store, '# Accepted', 0, [first.id]);
    expect(save(store, '# Accepted', 0, [first.id])).toEqual(saved);
    expect(store.snapshot('project-one').revisions).toHaveLength(1);
  });

  it('keeps pending edits outside accepted context and requires matching source versions', async () => {
    const { store, reference } = await imageFixture();
    save(store, '# Accepted calm design', 0, [reference.id]);
    const proposal = store.saveDesign('project-one', { content: '# New energetic proposal', expectedVersion: 1, requestId: 'propose', reason: 'Candidate variation', referenceIds: [reference.id], selectionFingerprint: store.selectionFingerprint('project-one') }, 'agent:designer').proposal!;
    expect(store.context('project-one')?.content).toContain('# Accepted calm design');
    expect(store.context('project-one')?.content).not.toContain('energetic');
    store.updateReference('project-one', reference.id, { expectedVersion: 1, requestId: 'changed-note', note: 'Avoid the color now' }, 'human', { human: true });
    expect(store.snapshot('project-one').proposals[0]?.stale).toBe(true);
    expect(() => store.decideProposal('project-one', proposal.id, 'accept', 'human')).toThrow();
    expect(store.snapshot('project-one').design?.revision.version).toBe(1);
  });

  it('accepts edited first proposals through human authority and preserves the source and author', async () => {
    const { store, reference } = await imageFixture();
    const proposal = store.saveDesign('project-one', { content: '# Suggested', expectedVersion: 0, requestId: 'draft', reason: 'Source analysis', referenceIds: [reference.id] }, 'agent:designer').proposal!;
    const result = store.decideProposal('project-one', proposal.id, 'accepted', 'human', { content: '# Edited and accepted', expectedVersion: 0, requestId: 'approve' });
    expect(result.proposal.state).toBe('accepted');
    expect(result.revision?.version).toBe(1);
    expect(result.revision?.provenance).toMatchObject({ editedBy: 'agent:designer', acceptedBy: 'human', editedBeforeAcceptance: true, proposalId: proposal.id });
    expect(store.snapshot('project-one').design?.referenceIds).toEqual([reference.id]);
    expect(store.context('project-one')?.content).toContain('# Edited and accepted');
  });

  it('rejects generic agent writes and cannot remove accepted design protection', () => {
    const { store, knowledge } = setup();
    expect(() => knowledge.writeRevision({ projectId: 'project-one', canonicalKey: 'project:design', docType: 'ux', title: 'Design', content: 'Bypass', provenance: {}, actor: 'agent:designer' })).toThrow();
    const result = save(store, '# Approved', 0);
    expect(() => knowledge.setProtection(result.document.id, false, 'human')).toThrow();
    expect(knowledge.getDocument(result.document.id).humanProtected).toBe(true);
  });

  it('rejects approval of a generic proposal without captured image provenance', () => {
    const { store, knowledge } = setup();
    const accepted = save(store, '# Approved', 0);
    const proposal = knowledge.proposeRevision({ documentId: accepted.document.id, content: 'Unknown image provenance', provenance: {}, actor: 'agent:other', reason: 'protected' });
    expect(() => store.decideProposal('project-one', proposal.id, 'accept', 'human')).toThrow();
  });
});

describe('design files and durable image history', () => {
  it('retains archived image bytes through sweep, discard and owner release', async () => {
    const { db, store, attachments, attachment, reference } = await imageFixture();
    save(store, '# Approved', 0, [reference.id]);
    store.updateReference('project-one', reference.id, { expectedVersion: 1, requestId: 'archive', archived: true }, 'human', { human: true });
    db.prepare("UPDATE attachments SET created_at='2020-01-01T00:00:00Z' WHERE id=?").run(attachment.id);
    expect(await attachments.sweep()).toBe(0);
    await expect(attachments.discard(attachment.id)).rejects.toThrow();
    attachments.link([attachment.id], 'chat_message', 'expired-fixture-owner');
    await attachments.release('chat_message', ['expired-fixture-owner']);
    expect((await attachments.content(attachment.id)).bytes).toEqual(PNG);
    const bundle = await store.bundle('project-one', 1);
    expect(readFileSync(bundle.images[0]!.path)).toEqual(PNG);
  });

  it('projects exact immutable revisions and restores old content as a new revision', async () => {
    const { store, knowledge, reference, root, events, db, attachments } = await imageFixture();
    const first = save(store, '# First', 0, [reference.id]);
    const old = await store.bundle('project-one', 1);
    expect(readFileSync(old.markdownPath, 'utf8')).toEqual(first.revision?.content);
    expect(readFileSync(old.markdownPath, 'utf8')).toContain(imageRelativePath(reference.attachment!));
    expect(statSync(old.markdownPath).mode & 0o777).toBe(0o400);
    expect(old.files.every((f) => f.withPrompt === false)).toBe(true);
    save(store, '# Second', 1, [reference.id]);
    store.restoreRevision('project-one', { version: 1, expectedVersion: 2, requestId: 'restore', reason: 'Return to the accepted first style' }, 'human');
    expect(store.snapshot('project-one').design?.revision.version).toBe(3);
    expect(store.context('project-one')?.content).toContain('# First');
    const restartedStore = new MoodboardStore({ db, events, knowledge, attachments, root: join(root, 'design') });
    expect(await restartedStore.bundle('project-one', 1)).toEqual(old);
    expect(restartedStore.snapshot('project-one').revisions).toHaveLength(3);
    expect(readFileSync(old.markdownPath, 'utf8')).toEqual(first.revision?.content);
  });

  it('allows editing Markdown and images in a separate worktree while protecting accepted files', async () => {
    const { store, reference, root, attachment } = await imageFixture();
    save(store, '# Existing', 0, [reference.id]);
    const cwd = join(root, 'other-worktree'); mkdirSync(cwd);
    const working = await store.createWorkingCopy('project-one', { scopeId: 'run:attempt', cwd, expectedVersion: 1 }, 'agent:designer');
    expect(working.markdownPath.startsWith(realpathSync(cwd))).toBe(true);
    writeFileSync(working.markdownPath, readFileSync(working.markdownPath, 'utf8').replace('# Existing', '# Revised by agent'));
    const changedPng = Buffer.concat([PNG, Buffer.from('different-bytes')]);
    writeFileSync(working.images[0]!.path, changedPng);
    const result = await store.importWorkingCopy('project-one', working.id, { scopeId: 'run:attempt', requestId: 'import', reason: 'Revise visual style' }, 'agent:designer');
    expect(result.proposal).toBeDefined();
    expect(store.context('project-one')?.content).toContain('# Existing');
    const refs = store.snapshot('project-one').proposals[0]!.referenceIds;
    expect(refs).toHaveLength(1);
    expect(refs[0]).not.toBe(reference.id);
    store.decideProposal('project-one', result.proposal!.id, 'accept', 'human');
    const next = await store.bundle('project-one');
    expect(readFileSync(next.images[0]!.path)).toEqual(changedPng);
    expect(next.images[0]!.attachmentId).not.toBe(attachment.id);
    expect(readFileSync((await store.bundle('project-one', 1)).images[0]!.path)).toEqual(PNG);
  });

  it('refuses foreign scopes, revoked imports, stale working copies and image path escapes', async () => {
    const { store, root } = setup();
    const cwd = join(root, 'worktree'); mkdirSync(cwd);
    const working = await store.createWorkingCopy('project-one', { scopeId: 'scope', cwd, expectedVersion: 0 }, 'agent:designer');
    writeFileSync(working.markdownPath, '# Draft');
    await expect(store.importWorkingCopy('project-two', working.id, { scopeId: 'scope', requestId: 'foreign', reason: 'Try' }, 'agent:designer')).rejects.toThrow();
    await expect(store.importWorkingCopy('project-one', working.id, { scopeId: 'wrong', requestId: 'wrong', reason: 'Try' }, 'agent:designer')).rejects.toThrow();
    await expect(store.importWorkingCopy('project-one', working.id, { scopeId: 'scope', requestId: 'revoked', reason: 'Try', assertCurrent: () => { throw new Error('revoked'); } }, 'agent:designer')).rejects.toThrow('revoked');
    expect(store.snapshot('project-one').proposals).toHaveLength(0);
    await expect(store.importImageFromWorkingCopy('project-one', working.id, { scopeId: 'scope', requestId: 'escape', reason: 'Try', path: '../secret.png', title: 'Escape' }, 'agent:designer')).rejects.toThrow();
    save(store, '# New human direction', 0);
    await expect(store.importWorkingCopy('project-one', working.id, { scopeId: 'scope', requestId: 'stale-copy', reason: 'Try' }, 'agent:designer')).rejects.toThrow();
  });

  it('refuses symlinks inside an assigned working copy', async () => {
    const { store, root } = setup();
    const cwd = join(root, 'worktree'); mkdirSync(cwd);
    const working = await store.createWorkingCopy('project-one', { scopeId: 'scope', cwd, expectedVersion: 0 }, 'agent:designer');
    const outside = join(root, 'outside'); mkdirSync(outside); writeFileSync(join(outside, 'private.png'), PNG);
    renameSync(join(working.dir, 'images'), join(working.dir, 'original-images'));
    symlinkSync(outside, join(working.dir, 'images'));
    await expect(store.importImageFromWorkingCopy('project-one', working.id, { scopeId: 'scope', requestId: 'symlink', reason: 'Try', path: 'images/private.png', title: 'Private' }, 'agent:designer')).rejects.toThrow();
    expect(store.snapshot('project-one').references).toHaveLength(0);
  });
});

it('deduplicates working-copy creation without overwriting an agent draft', async () => {
  const { store, root } = setup();
  const cwd = join(root, 'worktree'); mkdirSync(cwd);
  const input = { scopeId: 'scope', cwd, expectedVersion: 0, requestId: 'working-copy' };
  const first = await store.createWorkingCopy('project-one', input, 'agent:designer');
  writeFileSync(first.markdownPath, '# Draft in progress');
  const duplicate = await store.createWorkingCopy('project-one', input, 'agent:designer');
  expect(duplicate.id).toBe(first.id);
  expect(readFileSync(duplicate.markdownPath, 'utf8')).toBe('# Draft in progress');
  await expect(store.createWorkingCopy('project-one', { ...input, expectedVersion: 1 }, 'agent:designer')).rejects.toThrow();
});

it('publishes an explicitly accepted sample to the versioned agent design without a model pass', async () => {
  const { store, attachment } = await imageFixture();
  const accepted = store.addReference('project-one', { title: 'Approved home screen', attachmentId: attachment.id, state: 'approved-design', requestId: 'accept-sample' }, 'human', { human: true });
  expect(store.snapshot('project-one').design?.referenceIds).toEqual([accepted.id]);
  expect(store.context('project-one')?.content).toContain('Approved home screen');
  const first = await store.bundle('project-one', 1);
  expect(first.images).toHaveLength(1);
  store.updateReference('project-one', accepted.id, { expectedVersion: 1, requestId: 'unapprove-sample', state: 'candidate' }, 'human', { human: true });
  expect(store.snapshot('project-one').design?.revision.version).toBe(2);
  expect(store.snapshot('project-one').design?.referenceIds).toEqual([]);
  expect((await store.bundle('project-one')).images).toHaveLength(0);
  expect((await store.bundle('project-one', 1)).images).toHaveLength(1);
});

it('adds an approved sample to existing Markdown and archives it through a new revision', async () => {
  const { store, reference } = await imageFixture();
  save(store, '# Keep the established direction\n\nUse spacious controls.', 0);
  store.updateReference('project-one', reference.id, { expectedVersion: 1, requestId: 'approve-existing', state: 'approved-design' }, 'human', { human: true });
  expect(store.context('project-one')?.content).toContain('Use spacious controls.');
  expect(store.snapshot('project-one').design?.revision.version).toBe(2);
  expect(store.snapshot('project-one').design?.referenceIds).toEqual([reference.id]);
  store.updateReference('project-one', reference.id, { expectedVersion: 2, requestId: 'archive-approved', archived: true }, 'human', { human: true });
  expect(store.snapshot('project-one').design?.revision.version).toBe(3);
  expect(store.snapshot('project-one').design?.referenceIds).toEqual([]);
  expect((await store.bundle('project-one', 2)).images).toHaveLength(1);
});

it('reopens the durable database with the accepted design and archived image history intact', async () => {
  const original = setup(true);
  const attachment = await original.attachments.upload('project-one', { name: 'persistent.png', mime: '', bytes: PNG }, 'human');
  const reference = original.store.addReference('project-one', { title: 'Persistent approved sample', attachmentId: attachment.id, state: 'approved-design', requestId: 'persistent-reference' }, 'human', { human: true });
  original.store.updateReference('project-one', reference.id, { expectedVersion: 1, requestId: 'persistent-archive', archived: true }, 'human', { human: true });
  const firstBundle = await original.store.bundle('project-one', 1);
  original.db.close();
  const db = openDatabase(original.databasePath); databases.push(db);
  const events = new EventStore(db), knowledge = new KnowledgeStore(db, events);
  const attachments = new AttachmentStore({ db, events, projects: new ProjectRegistry(db, events, {} as RuntimeConfig), root: join(original.root, 'attachments') });
  const store = new MoodboardStore({ db, events, knowledge, attachments, root: join(original.root, 'design') });
  expect(store.snapshot('project-one').references[0]?.archivedAt).toBeTruthy();
  expect(store.snapshot('project-one').revisions.map((revision) => revision.version)).toEqual([2, 1]);
  expect(await attachments.sweep()).toBe(0);
  expect(await store.bundle('project-one', 1)).toEqual(firstBundle);
  expect(readFileSync(firstBundle.images[0]!.path)).toEqual(PNG);
});

it('deduplicates concurrent working-copy requests', async () => {
  const { store, root } = setup();
  const cwd = join(root, 'worktree'); mkdirSync(cwd);
  const input = { scopeId: 'scope', cwd, expectedVersion: 0, requestId: 'parallel-copy' };
  const [first, second] = await Promise.all([
    store.createWorkingCopy('project-one', input, 'agent:designer'),
    store.createWorkingCopy('project-one', input, 'agent:designer'),
  ]);
  expect(second).toEqual(first);
});

function chatAuthority(db: Db, cortex = false): DesignUserAuthorization {
  db.prepare("INSERT INTO agents (id,name,role,provider,system,created_at,updated_at) VALUES ('designer','Designer','designer','codex',?, '2026-10-26T00:00:00Z','2026-10-26T00:00:00Z')").run(cortex ? 'cortex' : null);
  db.prepare("INSERT INTO chat_conversations (id,project_id,agent_id,title,created_by,created_at,updated_at) VALUES ('design-chat','project-one',?,'Design changes','person','2026-10-26T00:00:00Z','2026-10-26T00:00:00Z')").run(cortex ? null : 'designer');
  db.prepare("INSERT INTO chat_messages (id,conversation_id,role,author,content,status,created_at) VALUES ('user-source','design-chat','user','person','Remove this reference and adjust the design.','done','2026-10-26T00:00:01Z')").run();
  db.prepare("INSERT INTO chat_messages (id,conversation_id,role,author,agent_id,status,provider,created_at) VALUES ('active-reply','design-chat','assistant',?,?,'running','codex','2026-10-26T00:00:01Z')").run(cortex ? 'Cortex' : 'Designer', cortex ? null : 'designer');
  return { conversationId: 'design-chat', userMessageId: 'user-source', replyMessageId: 'active-reply', actor: 'person' };
}

describe('user-directed design changes in primary chat', () => {
  it('removes an accepted human image only with a current human source and retains historical bytes', async () => {
    const { db, store, reference, attachments, attachment } = await imageFixture();
    const authorization = chatAuthority(db);
    save(store, `# Approved\n\n![A [nested] caption](<${imageRelativePath(attachment)}> 'Picture title')`, 0, [reference.id]);
    const pending = store.saveDesign('project-one', { content: '# Pending', expectedVersion: 1, requestId: 'pending-delete', reason: 'Pending change', referenceIds: [reference.id] }, 'agent:designer').proposal!;
    const input = { expectedVersion: 1, requestId: 'delete-request', reason: 'User requested removing this image' };
    expect(() => store.deleteReference('project-one', reference.id, input, 'agent:designer')).toThrow();
    const result = store.deleteReference('project-one', reference.id, input, 'agent:designer', authorization);
    expect(result.archivedAt).toBeTruthy();
    expect(store.snapshot('project-one').design?.revision.version).toBe(2);
    expect(store.context('project-one')?.content).toContain('A [nested] caption');
    expect(store.context('project-one')?.content).not.toContain(imageRelativePath(attachment));
    expect((await store.bundle('project-one')).images).toEqual([]);
    expect((await store.bundle('project-one', 1)).images).toHaveLength(1);
    expect((await attachments.content(attachment.id)).bytes).toEqual(PNG);
    expect(store.snapshot('project-one').proposals.find(item => item.id === pending.id)?.stale).toBe(true);
    expect(() => store.decideProposal('project-one', pending.id, 'accept', 'human')).toThrow();
    expect(store.snapshot('project-one').design?.revision.provenance.userAuthorization).toEqual(authorization);
    expect(store.deleteReference('project-one', reference.id, input, 'agent:designer', authorization)).toEqual(result);
    expect(store.snapshot('project-one').revisions).toHaveLength(2);
    expect(() => store.deleteReference('project-one', reference.id, { ...input, reason: 'Different request' }, 'agent:designer', authorization)).toThrow();
  });

  it('applies a requested chat edit and reference metadata update with source audit, without relaxing generic agent authority', async () => {
    const { db, store, reference } = await imageFixture();
    const authorization = chatAuthority(db);
    save(store, '# Accepted before chat', 0, [reference.id]);
    const input = { content: '# Revised by request', expectedVersion: 1, requestId: 'chat-save', reason: 'Requested design edit', referenceIds: [reference.id] };
    const result = store.saveDesignFromChat('project-one', input, 'agent:designer', authorization);
    expect(result.revision?.version).toBe(2);
    expect(result.proposal).toBeUndefined();
    expect(result.revision?.provenance).toMatchObject({ editedBy: 'agent:designer', source: 'human', userAuthorization: authorization });
    expect(store.saveDesignFromChat('project-one', input, 'agent:designer', authorization)).toEqual(result);
    const updated = store.updateReferenceFromChat('project-one', reference.id, { expectedVersion: 1, requestId: 'chat-note', reason: 'User requested new note', note: 'Use the spacing only' }, 'agent:designer', authorization);
    expect(updated.note).toBe('Use the spacing only');
    expect(updated.state).toBe('liked');
    expect(() => store.updateReference('project-one', reference.id, { expectedVersion: 2, requestId: 'ordinary-takeover', note: 'No request' }, 'agent:designer')).toThrow();
    expect(() => store.updateReferenceFromChat('project-one', reference.id, { expectedVersion: 2, requestId: 'implicit-like', reason: 'Attempt authority expansion', state: 'approved-design' } as never, 'agent:designer', authorization)).toThrow();
    expect(() => store.updateReferenceFromChat('project-one', reference.id, { expectedVersion: 2, requestId: 'implicit-delete', reason: 'Attempt authority expansion', archived: true } as never, 'agent:designer', authorization)).toThrow();
  });

  it.each(['wrong-project', 'wrong-author', 'wrong-agent', 'assistant-source', 'guest', 'round', 'task', 'done', 'newer-user', 'inactive-agent', 'inactive-project-agent', 'archived-project', 'source-after-reply'])('rejects %s authorization without mutation', async kind => {
    const { db, store, reference } = await imageFixture();
    const authorization = chatAuthority(db);
    save(store, '# Accepted', 0, [reference.id]);
    if (kind === 'wrong-project') db.prepare("UPDATE chat_conversations SET project_id='project-two' WHERE id='design-chat'").run();
    if (kind === 'wrong-author') authorization.actor = 'another-person';
    if (kind === 'assistant-source') db.prepare("UPDATE chat_messages SET role='assistant' WHERE id='user-source'").run();
    if (kind === 'guest') db.prepare("UPDATE chat_messages SET invited_by='person' WHERE id='active-reply'").run();
    if (kind === 'round') db.prepare("UPDATE chat_messages SET round='{}' WHERE id='active-reply'").run();
    if (kind === 'task') db.prepare("UPDATE chat_messages SET task_id='task-id' WHERE id='active-reply'").run();
    if (kind === 'done') db.prepare("UPDATE chat_messages SET status='done' WHERE id='active-reply'").run();
    if (kind === 'newer-user') db.prepare("INSERT INTO chat_messages (id,conversation_id,role,author,status,created_at) VALUES ('newer-user','design-chat','user','person','done','2026-10-26T00:00:02Z')").run();
    if (kind === 'inactive-agent') db.prepare("UPDATE agents SET active=0 WHERE id='designer'").run();
    if (kind === 'inactive-project-agent') db.prepare("UPDATE projects SET settings=? WHERE id='project-one'").run(JSON.stringify({ inactiveAgentIds: ['designer'] }));
    if (kind === 'archived-project') db.prepare("UPDATE projects SET status='archived' WHERE id='project-one'").run();
    if (kind === 'source-after-reply') db.prepare("UPDATE chat_messages SET created_at='2026-10-26T00:00:02Z' WHERE id='user-source'").run();
    expect(() => store.deleteReference('project-one', reference.id, { expectedVersion: 1, requestId: 'denied-delete', reason: 'Remove' }, kind === 'wrong-agent' ? 'agent:other' : 'agent:designer', authorization)).toThrow();
    expect(() => store.saveDesignFromChat('project-one', { content: '# Unauthorized', expectedVersion: 1, requestId: 'denied-save', reason: 'Edit' }, kind === 'wrong-agent' ? 'agent:other' : 'agent:designer', authorization)).toThrow();
    expect(store.snapshot('project-one').design?.revision.version).toBe(1);
    expect(store.getReference('project-one', reference.id).archivedAt).toBeNull();
  });

  it('accepts the active system Cortex identity and rejects stale reference versions', async () => {
    const { db, store, reference } = await imageFixture();
    const authorization = chatAuthority(db, true);
    expect(() => store.deleteReference('project-one', reference.id, { expectedVersion: 7, requestId: 'stale', reason: 'Remove' }, 'agent:designer', authorization)).toThrow();
    expect(store.deleteReference('project-one', reference.id, { expectedVersion: 1, requestId: 'cortex-delete', reason: 'Remove' }, 'agent:designer', authorization).archivedAt).toBeTruthy();
  });

  it('accepts the runtime Cortex identity without requiring a persisted agent row', async () => {
    const { db, store, reference } = await imageFixture();
    const authorization = chatAuthority(db, true);
    expect(store.deleteReference('project-one', reference.id, { expectedVersion: 1, requestId: 'synthetic-cortex-delete', reason: 'Remove' }, 'agent:cortex', authorization).archivedAt).toBeTruthy();
  });

  it('retains an inline image while another accepted reference still uses it', async () => {
    const { db, store, attachment, reference } = await imageFixture();
    const authorization = chatAuthority(db);
    const second = store.addReference('project-one', { title: 'Same picture', attachmentId: attachment.id, requestId: 'duplicate-image' }, 'human');
    const path = imageRelativePath(attachment);
    save(store, `# Shared picture\n\n![Keep this](<${path}> "Title")`, 0, [reference.id, second.id]);
    store.deleteReference('project-one', reference.id, { expectedVersion: 1, requestId: 'first-delete', reason: 'Remove first reference' }, 'agent:designer', authorization);
    expect(store.snapshot('project-one').design?.referenceIds).toEqual([second.id]);
    expect(store.context('project-one')?.content).toContain(`![Keep this](<${path}>`);
    store.deleteReference('project-one', second.id, { expectedVersion: 1, requestId: 'last-delete', reason: 'Remove last reference' }, 'agent:designer', authorization);
    expect(store.context('project-one')?.content).not.toContain(path);
    expect(store.context('project-one')?.content).toContain('Keep this');
  });
});
