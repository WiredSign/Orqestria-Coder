import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { git } from '../src/git.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';
const runtimes: Runtime[] = [];
afterEach(() => { for (const rt of runtimes.splice(0)) rt.close(); });
async function setup() {
  const dir = scratchDir(), rt = makeRuntime(dir), repo = await makeRepo(dir);
  runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: repo }, 'person');
  const commit = async () => { await git(repo, ['add', '.']); await git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'docs']); };
  return { rt, repo, project, commit };
}

it('registers a committed long contract and reads exact sections/pages without losing text', async () => {
  const { rt, repo, project, commit } = await setup();
  const content = '# Contract\n\n## Reservations\n' + 'Stock rules.\n'.repeat(7500) + '\n## Publication\nTwo approvals.\n';
  writeFileSync(join(repo, 'contract.md'), content); await commit();
  const doc = rt.knowledge.registerRepositorySource(project.id, { path: 'contract.md', title: 'Contract' }, 'person').document;
  writeFileSync(join(repo, 'contract.md'), 'Uncommitted changes must stay out');
  const index = rt.knowledge.readDocument(project.id, doc.id, { version: 1 });
  expect(index.sections.map(s => s.headingPath.at(-1))).toEqual(['Contract', 'Reservations', 'Publication']);
  const section = index.sections[1]!;
  let offset = 0, reconstructed = '';
  do {
    const page = rt.knowledge.readDocument(project.id, doc.id, { version: 1, sectionId: section.id, offset, limit: 4000 });
    reconstructed += page.content;
    if (page.nextOffset === null) break;
    expect(page.complete).toBe(false); offset = page.nextOffset;
  } while (offset < content.length);
  expect(reconstructed).toBe(content.slice(content.indexOf('## Reservations'), content.indexOf('## Publication')));
  expect(rt.knowledge.readDocument(project.id, doc.id, { version: 1, sectionId: index.sections[2]!.id }).content).toContain('Two approvals.');
  expect(() => rt.knowledge.humanEdit(doc.id, { content: 'Competing copy', expectedVersion: 1 }, 'person')).toThrow(expect.objectContaining({ code: 'conflict' }));
});

it('refreshes the registered default-branch snapshot, keeping old exact revisions readable', async () => {
  const { rt, repo, project, commit } = await setup();
  writeFileSync(join(repo, 'policy.md'), '# Approval\nTwo editors.'); await commit();
  const doc = rt.knowledge.registerRepositorySource(project.id, { path: 'policy.md', title: 'Policy' }, 'person').document;
  writeFileSync(join(repo, 'policy.md'), '# Approval\nThree editors.'); await commit();
  expect(rt.knowledge.metadata(doc.id).freshness).toBe('needs_review');
  const next = rt.knowledge.registerRepositorySource(project.id, { path: 'policy.md', title: 'Policy' }, 'person').document;
  expect(next.id).toBe(doc.id); expect(next.currentVersion).toBe(2);
  const old = rt.knowledge.readDocument(project.id, doc.id, { version: 1 });
  expect(old.metadata.freshness).toBe('needs_review');
  expect(rt.knowledge.readDocument(project.id, doc.id, { version: 1, sectionId: old.sections[0]!.id }).content).toContain('Two editors');
});

it('rejects paths outside the registered committed project, secrets, symlinks and foreign document IDs', async () => {
  const { rt, repo, project, commit } = await setup();
  mkdirSync(join(repo, 'secrets')); writeFileSync(join(repo, 'secrets', 'config.md'), 'secret');
  symlinkSync('README.md', join(repo, 'link.md')); writeFileSync(join(repo, '.env'), 'SECRET=value'); await commit();
  writeFileSync(join(repo, 'untracked.md'), 'draft');
  for (const path of ['../outside.md', '/etc/passwd', 'secrets/config.md', '.env', 'link.md', 'untracked.md']) {
    expect(() => rt.knowledge.registerRepositorySource(project.id, { path, title: 'Source' }, 'person')).toThrow(expect.objectContaining({ code: 'validation_error' }));
  }
  const other = await rt.projects.register({ repoPath: await makeRepo(scratchDir(), 'foreign') }, 'person');
  const doc = rt.knowledge.registerRepositorySource(project.id, { path: 'README.md', title: 'Readme' }, 'person').document;
  expect(() => rt.knowledge.readDocument(other.id, doc.id, { version: 1 })).toThrow(expect.objectContaining({ code: 'not_found' }));
});
