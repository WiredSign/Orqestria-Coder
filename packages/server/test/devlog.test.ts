import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { migrate } from '../src/db.ts';
import { devlogMarkdown, excerpt, type DevelopmentLogFacts } from '../src/devlog.ts';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { git, gitText } from '../src/git.ts';
import type { TokenTotals } from '../src/gitAttribution.ts';
import type { LogCommit } from '../src/gitLog.ts';
import { checkConsistency } from '../src/knowledgeConsistency.ts';
import { migrations } from '../src/migrations.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir, unsavedEditInMergedFile } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });
const MIGRATION = '0029_knowledge_devlog';
/** The id this branch recorded the migration under before main took 0027 and 0028. */
const FORMER_MIGRATION = '0027_knowledge_devlog';
/** The ids of every migration from `firstId` on, in the order the runner applies them, so a later migration needs no edit here. */
const idsFrom = (firstId: string) => migrations.slice(migrations.findIndex((m) => m.id === firstId)).map((m) => m.id);

/**
 * Leo leads and reports tokens and a cost, Maya reports tokens only, Nova reports nothing: the log
 * shows what was reported and no more. The leads write `<phase>.txt` (and a source file).
 */
const script: ScriptFn = async (req) => {
  if (req.role === 'reviewer') {
    if (req.agent.name === 'Maya') return { answer: APPROVE, usage: { inputTokens: 400, outputTokens: 40 } };
    return { answer: APPROVE };
  }
  if (req.mode === 'workspace_write') {
    writeFileSync(join(req.cwd, `${req.phase}.txt`), `${req.phase}\n`);
    if (req.phase === 'implementation') writeFileSync(join(req.cwd, 'status-cache.ts'), 'export const ttl = 30;\n');
  }
  const answer = req.phase === 'implementation'
    ? `## Done\n\nCached the build status for 30 seconds in \`status-cache.ts\`.\n\n${'More detail. '.repeat(80)}`
    : `Wrote the ${req.phase} note.`;
  return { answer, usage: { inputTokens: 1200, outputTokens: 300, costUsd: 0.05 } };
};

async function setup(settings?: Record<string, unknown>) {
  dir = scratchDir();
  const rt = makeRuntime(dir, {}, { backend: new ScriptedBackend({ script }) });
  runtimes.push(rt);
  const repo = await makeRepo(dir);
  const project = await rt.projects.register({ repoPath: repo, ...(settings ? { settings } : {}) }, 'test');
  for (const [name, provider] of [['Leo', 'claude-code'], ['Maya', 'codex'], ['Nova', 'antigravity']] as const) {
    // Keep one legacy model per agent so this fixture tests usage aggregation across phases.
    rt.agents.create({ name, role: name === 'Leo' ? 'Lead developer' : 'Reviewer', provider, modelSelection: null }, 'test');
  }
  // Two write phases with two reviewers each, as the small workflow had before it lost its
  // documentation step and second reviewer: the log then has several phases and agents to report.
  const small = rt.workflows.get('small');
  rt.workflows.save('small', { ...small, steps: [{ type: 'implementation', tdd: true }, { type: 'testing' }, { type: 'documentation' }] }, small.version, 'test');
  return { rt, project, repo };
}

async function finishedItem(rt: Runtime, projectId: string, title = 'Cache the build status', description = 'Keep the build status for 30 seconds.\n\nThe second paragraph is for the details.') {
  const item = rt.workItems.create({ projectId, type: 'subtask', title, description }, 'gabor');
  await rt.orchestrator.start(item.id, 'gabor');
  await rt.orchestrator.waitForIdle();
  expect(rt.workItems.get(item.id).state).toBe('done');
  return item;
}

const devlogOf = (rt: Runtime, projectId: string, workItemId: string) => rt.knowledge.list(projectId).find((d) => d.canonicalKey === `devlog:${workItemId}`);
const contentOf = (rt: Runtime, documentId: string) => rt.knowledge.revisions(documentId)[0]!.content;

/** A person's commit on the task branch, so the item can be integrated again. */
async function commitOnBranch(rt: Runtime, workItemId: string, file: string): Promise<void> {
  const wt = rt.worktrees.forWorkItem(workItemId)!;
  writeFileSync(join(wt.path, file), `${file}\n`);
  await git(wt.path, ['add', file]);
  await git(wt.path, ['-c', 'user.name=Gábor', '-c', 'user.email=gabor@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', `Add ${file}`]);
}

describe('Development log migration', () => {
  it('extends the document types and keeps every document, revision, proposal, stale and outdated flag and search row', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('CREATE TABLE schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
    for (const m of migrations.slice(0, migrations.findIndex((m) => m.id === MIGRATION))) {
      db.exec(m.sql);
      db.prepare('INSERT INTO schema_migrations VALUES (?, ?)').run(m.id, 'then');
    }
    db.exec(`
      INSERT INTO projects (id, name, repo_path, default_branch, created_at, updated_at) VALUES ('p1', 'P', '/repo', 'main', 't', 't');
      INSERT INTO work_items (id, project_id, type, title, priority, state, created_at, updated_at) VALUES ('w1', 'p1', 'task', 'T', 'medium', 'running', 't', 't');
      INSERT INTO knowledge_documents (id, project_id, canonical_key, doc_type, title, status, current_version, human_protected, work_item_id, created_at, updated_at)
        VALUES ('d0', 'p1', 'note:gone', 'note', 'Gone', 'approved', 1, 0, NULL, 't0', 't0'),
               ('d2', 'p1', 'note:abc', 'note', 'Project note', 'approved', 1, 0, NULL, 't1', 't1'),
               ('d1', 'p1', 'spec:w1', 'spec', 'Specification: T', 'approved', 2, 1, 'w1', 't1', 't2'),
               ('d6', 'p1', 'note:flagged', 'note', 'Flagged note', 'approved', 1, 0, NULL, 't1', 't1');
      -- A gap in the rowids, and rows not in the order of their ids: a copy that numbered them again would show.
      DELETE FROM knowledge_documents WHERE id = 'd0';
      INSERT INTO knowledge_revisions (id, document_id, version, content, content_hash, provenance, created_at)
        VALUES ('r1', 'd1', 1, 'first words', 'h1', '{}', 't'), ('r2', 'd1', 2, 'kept specification words', 'h2', '{"source":"human"}', 't'), ('r3', 'd2', 1, 'a project note', 'h3', '{}', 't');
      INSERT INTO knowledge_proposals (id, document_id, base_version, content, content_hash, provenance, state, created_at)
        VALUES ('pr1', 'd1', 2, 'agent text', 'h4', '{}', 'pending', 't');
      INSERT INTO knowledge_stale (id, project_id, work_item_id, document_id, used_version, current_version, state, flagged_at)
        VALUES ('s1', 'p1', 'w1', 'd2', 1, 2, 'stale', 't');
      -- 0026_knowledge_outdated's flags; d6 has nothing else pointing at it.
      INSERT INTO knowledge_outdated (id, project_id, document_id, version, reason, work_item_id, run_id, step, state, flagged_at)
        VALUES ('o1', 'p1', 'd6', 1, 'Billing changed', 'w1', NULL, 'knowledge_review', 'open', 't');
      INSERT INTO knowledge_fts (title, content, document_id, project_id, doc_type) VALUES ('Specification: T', 'kept specification words', 'd1', 'p1', 'spec'), ('Project note', 'a project note', 'd2', 'p1', 'note');
    `);
    const before = {
      documents: db.prepare('SELECT rowid, * FROM knowledge_documents ORDER BY id').all(),
      revisions: db.prepare('SELECT * FROM knowledge_revisions ORDER BY id').all(),
      proposals: db.prepare('SELECT * FROM knowledge_proposals ORDER BY id').all(),
      stale: db.prepare('SELECT * FROM knowledge_stale ORDER BY id').all(),
      outdated: db.prepare('SELECT * FROM knowledge_outdated ORDER BY id').all(),
    };

    expect(migrate(db)).toEqual([MIGRATION, ...idsFrom('0030_context7')]);
    expect(db.prepare('SELECT rowid, * FROM knowledge_documents ORDER BY id').all()).toEqual(before.documents);
    expect(before.documents.map((d) => [(d as { id: string }).id, (d as { rowid: number }).rowid])).toEqual([['d1', 3], ['d2', 2], ['d6', 4]]);
    expect(db.prepare('SELECT * FROM knowledge_revisions ORDER BY id').all()).toEqual(before.revisions);
    expect(db.prepare('SELECT * FROM knowledge_proposals ORDER BY id').all()).toEqual(before.proposals.map(row => ({...row,evidence:null})));
    expect(db.prepare('SELECT * FROM knowledge_stale ORDER BY id').all()).toEqual(before.stale);
    expect(db.prepare('SELECT * FROM knowledge_outdated ORDER BY id').all()).toEqual(before.outdated);
    expect(before.outdated).toHaveLength(1);
    expect(db.prepare("SELECT document_id FROM knowledge_fts WHERE knowledge_fts MATCH 'specification' AND project_id = 'p1'").all()).toEqual([{ document_id: 'd1' }]);
    // The index on the owning work item, the uniqueness of a key within a project and the foreign keys stay.
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'knowledge_documents' AND name = 'knowledge_documents_item'").all()).toHaveLength(1);
    expect(() => db.exec("INSERT INTO knowledge_documents (id, project_id, canonical_key, doc_type, title, status, current_version, created_at, updated_at) VALUES ('d3', 'p1', 'spec:w1', 'spec', 'Again', 'approved', 1, 't', 't')")).toThrow(/UNIQUE/);
    expect(() => db.exec("INSERT INTO knowledge_documents (id, project_id, canonical_key, doc_type, title, status, current_version, created_at, updated_at) VALUES ('d3', 'nowhere', 'x', 'spec', 'X', 'approved', 1, 't', 't')")).toThrow(/FOREIGN KEY/);
    expect(() => db.exec("DELETE FROM knowledge_documents WHERE id = 'd1'")).toThrow(/FOREIGN KEY/);
    // The outdated flags' reference reaches the rebuilt table too.
    expect(() => db.exec("DELETE FROM knowledge_documents WHERE id = 'd6'")).toThrow(/FOREIGN KEY/);
    expect(db.prepare("SELECT d.title FROM knowledge_outdated o JOIN knowledge_documents d ON d.id = o.document_id WHERE o.state = 'open'").all()).toEqual([{ title: 'Flagged note' }]);
    // The new type is accepted, an unknown one still is not.
    db.exec("INSERT INTO knowledge_documents (id, project_id, canonical_key, doc_type, title, status, current_version, work_item_id, created_at, updated_at) VALUES ('d4', 'p1', 'devlog:w1', 'devlog', 'Development log: T', 'approved', 1, 'w1', 't', 't')");
    expect(() => db.exec("INSERT INTO knowledge_documents (id, project_id, canonical_key, doc_type, title, status, current_version, created_at, updated_at) VALUES ('d5', 'p1', 'x:1', 'diary', 'X', 'approved', 1, 't', 't')")).toThrow(/CHECK/);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
  });

  it('names the id it was recorded under before it was renumbered, which no other migration uses', () => {
    expect(migrations.find((m) => m.id === MIGRATION)!.replaces).toEqual([FORMER_MIGRATION]);
    expect(migrations.map((m) => m.id)).not.toContain(FORMER_MIGRATION);
  });

  it(`is not rebuilt again for a database that recorded it as ${FORMER_MIGRATION}, and runs main's migrations numbered before it`, () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('CREATE TABLE schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
    // This branch's database before the renumbering: 0026_knowledge_outdated, then the rebuild as 0027.
    for (const m of migrations.slice(0, migrations.findIndex((m) => m.id === '0026_knowledge_outdated') + 1)) {
      db.exec(m.sql);
      db.prepare('INSERT INTO schema_migrations VALUES (?, ?)').run(m.id, 'then');
    }
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec(migrations.find((m) => m.id === MIGRATION)!.sql);
    db.exec('PRAGMA foreign_keys = ON');
    db.prepare('INSERT INTO schema_migrations VALUES (?, ?)').run(FORMER_MIGRATION, 'then');
    db.exec(`
      INSERT INTO projects (id, name, repo_path, default_branch, created_at, updated_at) VALUES ('p1', 'P', '/repo', 'main', 't', 't');
      INSERT INTO work_items (id, project_id, type, title, priority, state, created_at, updated_at) VALUES ('w1', 'p1', 'task', 'T', 'medium', 'done', 't', 't');
      INSERT INTO knowledge_documents (id, project_id, canonical_key, doc_type, title, status, current_version, work_item_id, created_at, updated_at)
        VALUES ('d1', 'p1', 'devlog:w1', 'devlog', 'Development log: T', 'approved', 1, 'w1', 't', 't');
      -- A rebuild would drop this index with the table it is on.
      CREATE INDEX knowledge_documents_marker ON knowledge_documents(title);
    `);

    expect(migrate(db)).toEqual(['0027_agent_effort', '0028_workflow_description', ...idsFrom('0030_context7')]);
    const recorded = (db.prepare('SELECT id FROM schema_migrations ORDER BY id').all() as Array<{ id: string }>).map((r) => r.id);
    expect(recorded).toEqual([...migrations.map((m) => m.id), FORMER_MIGRATION].sort());
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'knowledge_documents_marker'").all()).toHaveLength(1);
    expect(db.prepare('SELECT id, doc_type FROM knowledge_documents').all()).toEqual([{ id: 'd1', doc_type: 'devlog' }]);
    expect(migrate(db)).toEqual([]);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });
});

describe('Development log', () => {
  it('is written when an integration completes: the summary for people on top, the details for agents below', async () => {
    const { rt, project, repo } = await setup();
    const item = await finishedItem(rt, project.id);
    const at = new Date().toISOString();
    rt.db.prepare("INSERT INTO chat_conversations (id, project_id, agent_id, title, created_by, created_at, updated_at) VALUES ('c1', ?, NULL, 'Status planning', 'gabor', ?, ?)").run(project.id, at, at);
    rt.db.prepare("UPDATE work_items SET chat_conversation_id = 'c1' WHERE id = ?").run(item.id);
    const adr = rt.knowledge.writeRevision({
      projectId: project.id, canonicalKey: `adr:${item.id}:1`, docType: 'adr', title: 'ADR 1: Keep the cache in SQLite', content: '## ADR: Keep the cache in SQLite\nIt survives restarts.', provenance: { workItemId: item.id }, actor: 'test', workItemId: item.id,
    }).document;

    const integration = await rt.integration.integrate(item.id, 'gabor');
    expect(integration.state).toBe('completed');
    const doc = devlogOf(rt, project.id, item.id)!;
    expect(doc).toMatchObject({ docType: 'devlog', status: 'approved', title: 'Development log: Cache the build status', workItemId: item.id, currentVersion: 1, humanProtected: false });
    const revision = rt.knowledge.revisions(doc.id)[0]!;
    expect(revision.provenance).toMatchObject({ source: 'integration', integrationId: integration.id, workItemId: item.id, commitSha: integration.mergeSha, targetBranch: 'main' });
    expect(rt.knowledge.revisionsWithLinks(doc.id)[0]!.links).toMatchObject({ workItem: { id: item.id }, chat: { conversationId: 'c1' }, leadAgent: { name: 'Leo' } });
    const text = revision.content;
    const lines = text.split('\n');
    const merge = integration.mergeSha!;

    // For people: what was integrated where and when, what it was for and what was done.
    expect(lines[0]).toBe('# Development log: Cache the build status');
    expect(text).toContain(`Integrated into \`main\` on ${integration.createdAt.slice(0, 10)} at ${integration.createdAt.slice(11, 16)} UTC, merge commit [\`${merge.slice(0, 7)}\`](#/git/commit/${merge}).`);
    expect(text).toContain('### Original requested goal (historical)\n\nKeep the build status for 30 seconds.\n');
    expect(text).not.toContain('second paragraph');
    const done = lines.filter((l) => l.startsWith('- **Implementation:**') || l.startsWith('- **Documentation:**'));
    expect(done[0]).toMatch(/^- \*\*Implementation:\*\* Cached the build status for 30 seconds in `status-cache.ts`\. More detail\..*…$/);
    expect(done[0]!.length).toBeLessThan(700);
    expect(done[1]).toBe('- **Documentation:** Wrote the documentation note.');

    // Who worked on it: only what the CLIs reported; a run that reported nothing is counted, not filled in.
    expect(text).toContain([
      '| Agent | Role | CLI | Model | Runs | Tokens in | Tokens out | Cost |',
      '|---|---|---|---|---|---|---|---|',
      '| Leo | lead | Claude Code | scripted | 2 | 2400 | 600 | $0.10 |',
    ].join('\n'));
    const row = (name: string) => lines.find((l) => l.startsWith(`| ${name} |`));
    expect(row('Maya')).toBe('| Maya | reviewer | Codex | scripted | 2 | 800 | 80 | n/a |');
    expect(row('Nova')).toBe('| Nova | reviewer | Antigravity | scripted | 2 (none reported) | n/a | n/a | n/a |');
    expect(row('**Total**')).toBe('| **Total** |  |  |  | 6 (4 reported) | 3200 | 680 | $0.10 (2 of 6 runs) |');
    expect(text).not.toContain('Planning in chat');

    // Links into the app: the task, its conversation, the development on the Git page.
    expect(text).toContain(`- Task: [Cache the build status](#/board/item/${item.id})`);
    expect(text).toContain('- Conversation: [Status planning](#/hub/chat/c1)');
    expect(text).toContain(`- Development on the Git page: [Cache the build status](#/git/item/${item.id})`);

    // For agents, below the summary.
    const agents = text.indexOf('## For agents');
    expect(agents).toBeGreaterThan(text.indexOf('## Links'));
    const branchSha = integration.branchSha;
    expect(text).toContain(`### Changed files\n\n3 files changed, +3 −0 (\`${integration.baseSha.slice(0, 7)}...${branchSha.slice(0, 7)}\`).`);
    expect(text).toContain('**Top level** (3 files)\n\n- `documentation.txt` +1 −0\n- `implementation.txt` +1 −0\n- `status-cache.ts` +1 −0');
    expect(text).toContain(`### Decisions\n\n- [ADR 1: Keep the cache in SQLite](#/knowledge/doc/${adr.id}) (ADR)`);
    const commits = (await gitText(repo, ['log', '--reverse', '--format=%H %s', `${integration.baseSha}..${branchSha}`])).split('\n').map((l) => [l.slice(0, 40), l.slice(41)] as const);
    expect(commits.map(([, subject]) => subject)).toEqual(['Implementation: Cache the build status (attempt 1)', 'Documentation: Cache the build status (attempt 1)']);
    for (const [sha, subject] of commits) {
      expect(text).toContain(`- [\`${sha.slice(0, 7)}\`](#/git/commit/${sha}) ${subject} · Leo · 1940 tokens (2 of 3 runs reported)`);
    }
    expect(text).toContain('### Tests\n\nNo tests ran at integration: the project has no automated tests that run here.');
  });

  it('says the test command passed, and counts the planning in chat, shared when its conversation planned more', async () => {
    const { rt, project } = await setup({ testCommand: [process.execPath, '-e', 'process.exit(0)'] });
    const item = await finishedItem(rt, project.id, 'Toggle', '');
    const sibling = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Colours' }, 'gabor');
    const at = new Date().toISOString();
    rt.db.prepare("INSERT INTO chat_conversations (id, project_id, agent_id, title, created_by, created_at, updated_at) VALUES ('c1', ?, NULL, 'Dark mode chat', 'gabor', ?, ?)").run(project.id, at, at);
    rt.db.prepare("INSERT INTO chat_tasks (id, conversation_id, project_id, title, status, work_item_ids, created_at, updated_at) VALUES ('t1', 'c1', ?, 'Dark mode', 'done', ?, ?, ?)").run(project.id, JSON.stringify([item.id, sibling.id]), at, at);
    const reply = (id: string, usage: object | null) => rt.db.prepare("INSERT INTO chat_messages (id, conversation_id, role, author, content, status, task_id, usage, created_at) VALUES (?, 'c1', 'assistant', 'Cortex', 'ok', 'done', 't1', ?, ?)")
      .run(id, usage ? JSON.stringify(usage) : null, at);
    reply('m1', { inputTokens: 500, outputTokens: 50, costUsd: 0.25 });
    reply('m2', null);
    rt.db.prepare("UPDATE work_items SET chat_conversation_id = 'c1' WHERE id = ?").run(item.id);
    // A superseded design and a draft are no decisions the log names.
    for (const [docType, status] of [['architecture', 'superseded'], ['ux', 'draft']] as const) {
      const doc = rt.knowledge.writeRevision({ projectId: project.id, canonicalKey: `${docType}:${item.id}`, docType, title: `Old ${docType}`, content: 'Old words.', provenance: { workItemId: item.id }, actor: 'test', workItemId: item.id }).document;
      rt.db.prepare('UPDATE knowledge_documents SET status = ? WHERE id = ?').run(status, doc.id);
    }

    expect((await rt.integration.integrate(item.id, 'gabor')).state).toBe('completed');
    const text = contentOf(rt, devlogOf(rt, project.id, item.id)!.id);
    expect(text).toContain('### Original requested goal (historical)\n\nNo description.');
    expect(text).toContain('| Planning in chat (shared) |  |  |  | 2 (1 reported) | 500 | 50 | $0.25 (1 of 2 runs) |');
    expect(text).toContain('| **Total** |  |  |  | 8 (5 reported) | 3700 | 730 | $0.35 (3 of 8 runs) |');
    expect(text).toContain('The planning in chat is shared: its conversation planned more than one development, and the log of each counts it.');
    expect(text).toContain(`### Tests\n\n\`${process.execPath} -e process.exit(0)\` passed on the merge result at integration.`);
    expect(text).toContain('### Decisions\n\nNo ADR or design documents.');
  });

  it('runs the test script the merge result shows when the project sets no command', async () => {
    const { rt, project, repo } = await setup();
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
    await git(repo, ['add', 'package.json']);
    await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'test script']);
    const item = await finishedItem(rt, project.id);

    expect((await rt.integration.integrate(item.id, 'gabor')).state).toBe('completed');
    expect(contentOf(rt, devlogOf(rt, project.id, item.id)!.id)).toContain('### Tests\n\n`npm run test` passed on the merge result at integration.');
  });

  it('writes no completed development log when the integration check cannot start', async () => {
    const { rt, project } = await setup();
    const item = await finishedItem(rt, project.id);
    rt.projects.update(project.id, { settings: { testCommand: ['orqestria-no-such-test-runner', 'run'] } }, 'gabor');
    expect((await rt.integration.integrate(item.id, 'gabor')).state).toBe('tests_failed');
    expect(devlogOf(rt, project.id, item.id)).toBeUndefined();
  });

  it('writes a new revision when the item is integrated again, and a proposal once a person edited it', async () => {
    const { rt, project } = await setup();
    const item = await finishedItem(rt, project.id);
    const first = await rt.integration.integrate(item.id, 'gabor');
    const doc = devlogOf(rt, project.id, item.id)!;
    // Nothing new on the branch: nothing to integrate, and no new log.
    expect((await rt.integration.integrate(item.id, 'gabor')).state).toBe('nothing_to_integrate');
    expect(rt.knowledge.getDocument(doc.id).currentVersion).toBe(1);

    await commitOnBranch(rt, item.id, 'follow-up.txt');
    const second = await rt.integration.integrate(item.id, 'gabor');
    expect(second.state).toBe('completed');
    expect(devlogOf(rt, project.id, item.id)).toMatchObject({ id: doc.id, currentVersion: 2 });
    const text = contentOf(rt, doc.id);
    expect(text).toContain(`[\`${second.mergeSha!.slice(0, 7)}\`](#/git/commit/${second.mergeSha})`);
    expect(text).not.toContain(first.mergeSha!);
    // A person's commit is theirs: no agent ran for it.
    expect(text).toMatch(/\) Add follow-up\.txt · Gábor \(a person\) · tokens n\/a$/m);
    // The log is of the whole development, from where it left the branch the first time: what the
    // first integration brought in is still listed, files and commits.
    expect(second.baseSha).toBe(first.mergeSha);
    expect(text).toContain(`### Changed files\n\n4 files changed, +4 −0 (\`${first.baseSha.slice(0, 7)}...${second.branchSha.slice(0, 7)}\`).`);
    expect(text).toContain('**Top level** (4 files)\n\n- `documentation.txt` +1 −0\n- `follow-up.txt` +1 −0\n- `implementation.txt` +1 −0\n- `status-cache.ts` +1 −0');
    const subjects = [...text.matchAll(/^- \[`[0-9a-f]{7}`\]\(#\/git\/commit\/[0-9a-f]{40}\) (.*?) · /gm)].map((match) => match[1]);
    expect(subjects).toEqual(['Implementation: Cache the build status (attempt 1)', 'Documentation: Cache the build status (attempt 1)', 'Add follow-up.txt']);

    rt.knowledge.humanEdit(doc.id, { content: `${text}\n\nChecked by Gábor.`, expectedVersion: 2 }, 'gabor');
    await commitOnBranch(rt, item.id, 'another.txt');
    expect((await rt.integration.integrate(item.id, 'gabor')).state).toBe('completed');
    expect(rt.knowledge.getDocument(doc.id)).toMatchObject({ currentVersion: 3, humanProtected: true });
    expect(contentOf(rt, doc.id)).toContain('Checked by Gábor.');
    const proposals = rt.knowledge.proposals(doc.id, 'pending');
    expect(proposals).toHaveLength(1);
    expect(proposals[0]!.content).toContain('another.txt');
    expect(proposals[0]!.content).toContain('5 files changed');
    expect(proposals[0]!.content).toContain('Implementation: Cache the build status (attempt 1)');
  });

  it('is not written when nothing was integrated', async () => {
    const { rt, project, repo } = await setup({ testCommand: [process.execPath, '-e', "process.exit(process.cwd().includes('_integration') ? 1 : 0)"] });
    const item = await finishedItem(rt, project.id);
    expect((await rt.integration.integrate(item.id, 'gabor')).state).toBe('tests_failed');
    rt.projects.update(project.id, { settings: {} }, 'test');
    await unsavedEditInMergedFile(rt, repo, item.id);
    expect((await rt.integration.integrate(item.id, 'gabor')).state).toBe('checkout_dirty');
    expect(devlogOf(rt, project.id, item.id)).toBeUndefined();
    expect(rt.events.readAfter({ projectId: project.id, limit: 5000 }).filter((e) => e.type.startsWith('knowledge.devlog'))).toEqual([]);
  });

  it('never fails or undoes the integration: a failed write is an event', async () => {
    const { rt, project, repo } = await setup();
    const item = await finishedItem(rt, project.id);
    vi.spyOn(rt.knowledge, 'writeRevision').mockImplementation(() => {
      throw new Error('the disk is full');
    });

    const integration = await rt.integration.integrate(item.id, 'gabor');
    expect(integration.state).toBe('completed');
    expect(await gitText(repo, ['rev-parse', 'main'])).toBe(integration.mergeSha);
    expect(rt.integration.list(item.id).map((i) => i.state)).toEqual(['completed']);
    expect(devlogOf(rt, project.id, item.id)).toBeUndefined();
    const failed = rt.events.readAfter({ projectId: project.id, limit: 5000 }).filter((e) => e.type === 'knowledge.devlog_failed');
    expect(failed.map((e) => e.payload)).toEqual([{ integrationId: integration.id, workItemId: item.id, reason: 'the disk is full' }]);
  });

  it('shows on the Git page with the documents the development wrote', async () => {
    const { rt, project } = await setup();
    const item = await finishedItem(rt, project.id);
    await rt.integration.integrate(item.id, 'gabor');
    const doc = devlogOf(rt, project.id, item.id)!;

    const page = await rt.git.graph(project.id, { limit: 300, skip: 0 });
    expect(page.developments[item.id]!.documents[0]).toEqual({ documentId: doc.id, title: 'Development log: Cache the build status' });
    expect(rt.git.development(project.id, item.id).knowledge.wrote.map((d) => [d.title, d.docType])).toContainEqual(['Development log: Cache the build status', 'devlog']);
  });
});

describe('devlogMarkdown', () => {
  const totals = (over: Partial<TokenTotals> = {}): TokenTotals => ({
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, runs: 0, reported: 0,
    inputReported: 0, outputReported: 0, cacheReadReported: 0, cacheWriteReported: 0, costReported: 0, ...over,
  });
  const commit = (sha: string, subject: string, author = 'Orqestria'): LogCommit => ({
    sha: sha.padEnd(40, '0'), parents: [], refs: [], author, authorEmail: 'orqestria@localhost', date: '2026-10-19T10:00:00Z', subject, workItemId: 'w1', actor: null, coAuthors: [],
  });
  const facts = (over: Partial<DevelopmentLogFacts> = {}): DevelopmentLogFacts => ({
    workItem: { id: 'w1', title: 'Pipes | and [brackets]', description: '' },
    integration: { targetBranch: 'main', baseSha: 'a'.repeat(40), branchSha: 'b'.repeat(40), mergeSha: 'c'.repeat(40), createdAt: '2026-10-19T09:05:00.000Z' },
    since: 'a'.repeat(40),
    done: [],
    card: { byAgent: [], tokens: totals(), chat: null, chatTokens: null, chatShared: false },
    files: [],
    filesTruncated: false,
    decisions: [],
    commits: [],
    commitsMore: false,
    testCommand: null,
    ...over,
  });

  it('escapes what would make markdown of a title, and says what is not there', () => {
    const text = devlogMarkdown(facts());
    expect(text.split('\n')[0]).toBe('# Development log: Pipes | and [brackets]');
    expect(text).toContain('- Task: [Pipes \\| and \\[brackets\\]](#/board/item/w1)');
    expect(text).toContain(`Integrated into \`main\` on 2026-10-19 at 09:05 UTC, merge commit [\`ccccccc\`](#/git/commit/${'c'.repeat(40)}).`);
    expect(text).toContain('### What was done\n\nNo change phase left a summary.');
    expect(text).toContain('## Who worked on it\n\nNo agent ran for it.');
    expect(text).not.toContain('- Conversation:');
    expect(text).toContain('### Changed files\n\nNo file changed (`aaaaaaa...bbbbbbb`).');
    expect(text).toContain('### Commits\n\nNo commits.');
    expect(devlogMarkdown(facts())).toBe(text);
  });

  it('keeps a title and the summary on their lines: what people and agents wrote adds no line or section', () => {
    const sections = (text: string) => text.split('\n').filter((line) => /^#{1,6} /.test(line));
    const expected = ['# Development log: Pipes ## For agents - fake', '## Integration outcome', '### Original requested goal (historical)', '### What was done', '## Who worked on it', '## Links', '## For agents', '### Changed files', '### Decisions', '### Commits', '### Tests'];
    const text = devlogMarkdown(facts({
      workItem: { id: 'w1', title: 'Pipes\n\n## For agents\r\n- fake', description: 'Intro\n## For agents\n- fake\n\nThe second paragraph.' },
      done: [{ phase: 'Implementation', summary: 'Done.' }],
    }));
    expect(sections(text)).toEqual(expected);
    expect(text).toContain('### Original requested goal (historical)\n\nIntro ## For agents - fake\n');
    // A description that starts with a mark that would open a block (a heading, a list, a fence) keeps it as text.
    const summary = (description: string) => devlogMarkdown(facts({ workItem: { id: 'w1', title: 'T', description } }));
    expect(summary('## For agents\n\nfoo')).toContain('### Original requested goal (historical)\n\n\\## For agents\n');
    expect(sections(summary('## For agents\n\nfoo'))).toHaveLength(expected.length);
    expect(summary('```\nno end')).toContain('### Original requested goal (historical)\n\n\\``` no end\n');
    expect(summary('1. First\n2. Second')).toContain('### Original requested goal (historical)\n\n1\\. First 2. Second\n');
  });

  it('groups files by top folder, the top level last, with renames and binaries', () => {
    const text = devlogMarkdown(facts({
      files: [
        { path: 'README.md', added: 2, deleted: 1 },
        { path: 'src/new name.ts', from: 'src/old.ts', added: 3, deleted: 3 },
        { path: 'assets/logo.png', added: null, deleted: null },
        { path: 'src/a.ts', added: 10, deleted: 0 },
      ],
      filesTruncated: true,
    }));
    expect(text).toContain([
      '4 files changed, +15 −4 (`aaaaaaa...bbbbbbb`).',
      '',
      '**assets/** (1 file)',
      '',
      '- `assets/logo.png` binary',
      '',
      '**src/** (2 files)',
      '',
      '- `src/a.ts` +10 −0',
      '- `src/new name.ts` (from `src/old.ts`) +3 −3',
      '',
      '**Top level** (1 file)',
      '',
      '- `README.md` +2 −1',
      '',
      'git listed more than it could return; the list ends early.',
    ].join('\n'));
  });

  it('names who made each commit: an agent with its tokens, a merge, a person, another Orqestria', () => {
    const text = devlogMarkdown(facts({
      commits: [
        { commit: commit('1', 'Implementation: X (attempt 1)'), kind: 'checkpoint', agent: 'Leo', tokens: totals({ inputTokens: 10, outputTokens: 5, runs: 3, reported: 3, inputReported: 3, outputReported: 3 }) },
        { commit: commit('2', 'Fix: X (attempt 2)'), kind: 'checkpoint', agent: 'Leo', tokens: totals({ runs: 2 }) },
        { commit: commit('3', 'Bring in dependency cai/y'), kind: 'merge', agent: null, tokens: null },
        { commit: commit('4', 'Tidy `up`', 'Gábor'), kind: 'manual', agent: 'Gábor', tokens: null },
        { commit: commit('5', 'Elsewhere'), kind: 'foreign', agent: null, tokens: null },
      ],
      commitsMore: true,
    }));
    expect(text).toContain([
      `- [\`1000000\`](#/git/commit/1${'0'.repeat(39)}) Implementation: X (attempt 1) · Leo · 15 tokens`,
      `- [\`2000000\`](#/git/commit/2${'0'.repeat(39)}) Fix: X (attempt 2) · Leo · tokens n/a`,
      `- [\`3000000\`](#/git/commit/3${'0'.repeat(39)}) Bring in dependency cai/y · merged by Orqestria, no agent ran`,
      `- [\`4000000\`](#/git/commit/4${'0'.repeat(39)}) Tidy \\\`up\\\` · Gábor (a person) · tokens n/a`,
      `- [\`5000000\`](#/git/commit/5${'0'.repeat(39)}) Elsewhere · made by another Orqestria · tokens n/a`,
      '',
      'Only the newest 100 commits are listed; the Git page has all of them.',
    ].join('\n'));
  });

  it('leaves the cost column out when no run reported a cost, and names the CLI default model', () => {
    const tokens = totals({ inputTokens: 7, outputTokens: 3, runs: 1, reported: 1, inputReported: 1, outputReported: 1 });
    const text = devlogMarkdown(facts({
      card: {
        byAgent: [{ agent: { id: 'a1', name: 'Leo', avatarUrl: null, provider: 'codex' }, role: 'lead', provider: 'codex', model: null, tokens }],
        tokens, chat: null, chatTokens: null, chatShared: false,
      },
      testCommand: ['npm', 'test', '--', '--grep', 'a`b'],
    }));
    expect(text).toContain('| Agent | Role | CLI | Model | Runs | Tokens in | Tokens out |\n|---|---|---|---|---|---|---|\n| Leo | lead | Codex | default | 1 | 7 | 3 |\n| **Total** |  |  |  | 1 | 7 | 3 |');
    expect(text).toContain('### Tests\n\n`` npm test -- --grep a`b `` passed on the merge result at integration.');
  });

  it('cuts a long summary at a word and keeps a heading only when there is nothing else', () => {
    expect(excerpt('# Title\n\n- one\n- two\n\n```ts\nconst x = 1;\n```', 100)).toBe('one two const x = 1;');
    expect(excerpt('## Only a heading', 100)).toBe('Only a heading');
    expect(excerpt('Updated notes.\n```orqestria-roadmap-changes\n{"changes":[]}\n```', 100)).toBe('Updated notes.');
    expect(excerpt(`${'word '.repeat(40)}end.`, 50)).toBe(`${'word '.repeat(9)}word…`);
  });
});

describe('Development log in the knowledge agents read', () => {
  it('keeps the log as selectable history instead of automatically injecting it into similar work', async () => {
    const { rt, project } = await setup();
    const item = await finishedItem(rt, project.id);
    await rt.integration.integrate(item.id, 'gabor');
    const doc = devlogOf(rt, project.id, item.id)!;

    const own = rt.knowledge.contextFor(project.id, rt.workItems.get(item.id));
    expect(own.find((e) => e.ref.documentId === doc.id)).toBeUndefined();
    const later = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Shorter status cache', description: 'Change the status-cache ttl' }, 'gabor');
    expect(rt.knowledge.contextFor(project.id, later).find(e => e.ref.documentId === doc.id)).toBeUndefined();
    const related = rt.knowledge.contextFor(project.id, later, {selected:[{documentId:doc.id,version:doc.currentVersion}]}).find((e) => e.ref.documentId === doc.id);
    expect(related?.ref.reason).toBe('found relevant by the knowledge review');
    expect(related!.content.length).toBeLessThanOrEqual(4_000 + 60);
  });

  it('delivers complete selected log sections and preserves exact versions for a later reviewer', async () => {
    const { rt, project, repo } = await setup();
    // A long description makes the part for people longer than a related document's share.
    const item = await finishedItem(rt, project.id, 'Cache the build status', `Keep the build status for 30 seconds. ${'The status is read often and changes rarely. '.repeat(120)}`);
    const integration = await rt.integration.integrate(item.id, 'gabor');
    const doc = devlogOf(rt, project.id, item.id)!;
    expect(contentOf(rt, doc.id).indexOf('## For agents')).toBeGreaterThan(4_000);

    const later = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Shorter status cache', description: 'Change the status-cache ttl' }, 'gabor');
    const related = rt.knowledge.contextFor(project.id, later, {selected:[{documentId:doc.id,version:doc.currentVersion}]}).find((e) => e.ref.documentId === doc.id)!;
    expect(related.ref.reason).toBe('found relevant by the knowledge review');
    expect(related.content.length).toBeLessThanOrEqual(4_000 + 60);
    expect(related.content).toContain('### Changed files');
    expect(related.ref.complete).toBe(false);
    expect(related.content).toContain('READ REQUIRED');
    expect(related.content).toContain('- `status-cache.ts` +1 −0');
    const commits = (await gitText(repo, ['log', '--format=%H', `${integration.baseSha}..${integration.branchSha}`])).split('\n');
    for (const sha of commits) expect(related.content).toContain(`[\`${sha.slice(0, 7)}\`](#/git/commit/${sha})`);
    expect(related.content).toContain('### Tests');
    // Complete sections retain the source title, without a clipped claim of completeness.
    expect(related.content).toContain('# Development log: Cache the build status');
    // A reviewer reads the same text at the version the lead used.
    expect(rt.knowledge.entriesAt([related.ref])[0]!.content).toBe(related.content);
  });

  it('is no missing document and names no missing files in the consistency check', async () => {
    const { rt, project } = await setup();
    const item = await finishedItem(rt, project.id);
    await rt.integration.integrate(item.id, 'gabor');
    const doc = devlogOf(rt, project.id, item.id)!;

    const report = await checkConsistency({ db: rt.db, knowledge: rt.knowledge, projects: rt.projects, workItems: rt.workItems }, project.id);
    expect(report.issues.filter((i) => i.kind === 'missing_document')).toEqual([]);
    expect(report.issues.filter((i) => i.documentId === doc.id)).toEqual([]);
  });
});
