import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { gitText } from '../src/git.ts';
import { DomainError } from '../src/errors.ts';
import { migrate, openDatabase } from '../src/db.ts';
import { migrations } from '../src/migrations.ts';
import { roadmapSnapshot } from '../src/roadmap/snapshot.ts';
import type { Runtime } from '../src/runtime.ts';
import type { CheckDef } from '../src/roadmap/types.ts';
import { cleanup, makeRepo, makeRoadmapRuntime as makeRuntime, scratchDir } from './helpers.ts';
import { completedRoadmapIntegration, savePendingChecks } from './roadmapFixtures.ts';

let dir: string;
let rt: Runtime;
let projectId: string;

beforeEach(async () => {
  dir = scratchDir();
  rt = makeRuntime(dir);
  const repo = await makeRepo(dir);
  projectId = (await rt.projects.register({ repoPath: repo }, 't')).id;
  evidence.commit = await gitText(repo, ['rev-parse', 'HEAD']);
});

afterEach(() => {
  rt.close();
  cleanup(dir);
});

function codeOf(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (error) {
    return error instanceof DomainError ? error.code : 'other';
  }
}

const evidence = { log: ['ok'], pictures: [], failedStep: null, reason: null, commit: 'abc', workItemId: null };

describe('roadmap evidence', () => {
  it('keeps every check in a criterion batch and replaces only its previous generation', () => {
    const part = rt.roadmap.createItem({ projectId, parentId: null, title: 'Compiler targets', committed: true }, 't');
    const c = rt.roadmap.addCriterion(projectId, part.id, 'Both compiler targets build', 't');
    const other = rt.roadmap.addCriterion(projectId, part.id, 'The package has its licence', 't');
    const definition: CheckDef = { criterionId: c.id, kind: 'command', argv: ['compiler', '--target', 'native'] };
    const authored = { criterionVersions: { [c.id]: c.version, [other.id]: other.version } };
    const old = rt.roadmapEvidence.saveChecks(projectId, [definition, { ...definition, criterionId: other.id }], 'author', null, authored);
    const batch = rt.roadmapEvidence.saveChecks(projectId, [definition, { ...definition, argv: ['compiler', '--target', 'wasm'] }], 'author', null, authored);

    expect(rt.roadmapEvidence.currentChecks(projectId).map(check => check.id)).toEqual([old[1]!.id, ...batch.map(check => check.id)]);
    for (const check of batch) expect(rt.roadmapEvidence.record(projectId, {
      criterionId: c.id, checkId: check.id, kind: 'command', result: 'passed', stage: 'default', evidence, by: 'runtime',
    })).not.toBeNull();

    const next = rt.roadmapEvidence.saveChecks(projectId, [definition], 'author', null, authored);
    expect(rt.roadmapEvidence.currentChecks(projectId).map(check => check.id)).toEqual([old[1]!.id, next[0]!.id]);
    for (const check of batch) expect(rt.roadmapEvidence.record(projectId, {
      criterionId: c.id, checkId: check.id, kind: 'command', result: 'passed', stage: 'default', evidence, by: 'runtime',
    })).toBeNull();
  });

  it('retains the complete task batch through reading, merge promotion and repeated promotion', () => {
    const part = rt.roadmap.createItem({ projectId, parentId: null, title: 'Browser journeys', committed: true }, 't');
    const c = rt.roadmap.addCriterion(projectId, part.id, 'People can create and reopen a note', 't');
    const defs: CheckDef[] = [
      { criterionId: c.id, kind: 'browser', steps: [{ goto: '/notes/new' }, { expectText: 'New note' }] },
      { criterionId: c.id, kind: 'browser', steps: [{ goto: '/notes' }, { expectText: 'Saved notes' }] },
    ];
    const work = rt.workItems.create({ projectId, type: 'task', title: 'Notes flow' }, 't');
    const other = rt.workItems.create({ projectId, type: 'task', title: 'Other task' }, 't');
    const [previous] = rt.roadmapEvidence.saveChecks(projectId, [defs[0]!], 'author', null, { criterionVersions: { [c.id]: c.version } });
    const pending = savePendingChecks(rt, projectId, work.id, defs, evidence.commit);
    const unrelated = savePendingChecks(rt, projectId, other.id, [defs[0]!], evidence.commit);
    expect(rt.roadmapEvidence.checksOfWorkItem(projectId, work.id).map(check => check.id).sort()).toEqual(pending.map(check => check.id).sort());
    expect(rt.roadmapEvidence.checksOfWorkItem(projectId, other.id).map(check => check.id)).toEqual(unrelated.map(check => check.id));
    expect(rt.roadmapEvidence.currentChecks(projectId).map(check => check.id)).toEqual([previous!.id]);

    const integration = completedRoadmapIntegration(rt, projectId, work.id, evidence.commit);
    const ids = pending.map(check => check.id);
    expect(rt.roadmapEvidence.promoteChecks(projectId, ids, integration.id).map(check => check.id)).toEqual(ids);
    expect(rt.roadmapEvidence.currentChecks(projectId).map(check => check.id)).toEqual(ids);
    expect(rt.roadmapEvidence.promoteChecks(projectId, ids, integration.id).map(check => check.id)).toEqual(ids);
    expect(rt.roadmapEvidence.currentChecks(projectId).map(check => check.id)).toEqual(ids);
  });

  it('settles freshness only after one recorded batch includes every current check for the same commit', () => {
    const part = rt.roadmap.createItem({ projectId, parentId: null, title: 'Compiler targets', committed: true }, 't');
    const c = rt.roadmap.addCriterion(projectId, part.id, 'Both targets build', 't');
    const defs: CheckDef[] = ['native', 'wasm'].map(target => ({ criterionId: c.id, kind: 'command', argv: ['compiler', target] }));
    const checks = rt.roadmapEvidence.saveChecks(projectId, defs, 'author', null, { criterionVersions: { [c.id]: c.version } });
    rt.roadmapEvidence.freshness.invalidateParts(projectId, [part.id]);
    const token = rt.roadmapEvidence.freshness.tokens(projectId, [c.id])[c.id];
    expect(token).not.toBeNull();
    rt.roadmapEvidence.record(projectId, { criterionId: c.id, checkId: checks[0]!.id, kind: 'command', result: 'passed', stage: 'default', evidence, by: 'runtime' });
    expect(rt.roadmapEvidence.freshness.tokens(projectId, [c.id])[c.id]).toBe(token);
    expect(roadmapSnapshot(rt, projectId).progress.total.percent).toBe(0);
    rt.roadmapEvidence.record(projectId, { criterionId: c.id, checkId: checks[1]!.id, kind: 'command', result: 'failed', stage: 'default', evidence, by: 'runtime' });
    expect(rt.roadmapEvidence.freshness.tokens(projectId, [c.id])[c.id]).toBe(token);
    rt.roadmapEvidence.recordBatch(projectId, checks.map((check, index) => ({ criterionId: c.id, checkId: check.id, kind: 'command', result: index === 0 ? 'passed' : 'failed', stage: 'default', evidence, by: 'runtime' })));
    expect(rt.roadmapEvidence.freshness.tokens(projectId, [c.id])[c.id]).toBeNull();
    expect(roadmapSnapshot(rt, projectId).progress.criteria[c.id]!.state).toBe('failed');
  });

  it('rejects a stale peer group before writing any receipts while preserving an independent criterion', () => {
    const part = rt.roadmap.createItem({ projectId, parentId: null, title: 'Compiler targets', committed: true }, 't');
    const c = rt.roadmap.addCriterion(projectId, part.id, 'Both targets build', 't');
    const other = rt.roadmap.addCriterion(projectId, part.id, 'The manifest parses', 't');
    const defs: CheckDef[] = ['native', 'wasm'].map(target => ({ criterionId: c.id, kind: 'command', argv: ['compiler', target] }));
    const checks = rt.roadmapEvidence.saveChecks(projectId, [...defs, { criterionId: other.id, kind: 'command', argv: ['manifest', 'check'] }], 'author', null, { criterionVersions: { [c.id]: c.version, [other.id]: other.version } });
    rt.roadmapEvidence.freshness.onPending = undefined;
    rt.roadmapEvidence.freshness.invalidateParts(projectId, [part.id]);
    const tokens = rt.roadmapEvidence.freshness.tokens(projectId, [c.id, other.id]);
    const records = checks.map(check => ({ criterionId: check.criterionId, checkId: check.id, kind: 'command' as const, result: 'passed' as const, stage: 'default' as const, evidence, by: 'runtime' }));
    const saved = rt.roadmapEvidence.recordBatch(projectId, records, { ...tokens, [c.id]: 'stale-token' });
    expect(saved.slice(0, 2)).toEqual([null, null]);
    expect(saved[2]?.criterionId).toBe(other.id);
    expect(rt.roadmapEvidence.verifications(projectId).map(entry => entry.criterionId)).toEqual([other.id]);
    expect(rt.roadmapEvidence.freshness.tokens(projectId, [c.id])[c.id]).toBe(tokens[c.id]);
  });

  it('keeps the host process receipt with the recorded check evidence', () => {
    const part = rt.roadmap.createItem({ projectId, parentId: null, title: 'Compiler target', committed: true }, 't');
    const c = rt.roadmap.addCriterion(projectId, part.id, 'The target builds', 't');
    const execution = { runner: 'project_verification' as const, state: 'completed' as const, argv: ['compiler', 'native'], exitCode: 1, signal: null, timedOut: false, cancelled: false, durationMs: 20 };
    const detail = { ...evidence, execution };
    const recorded = rt.roadmapEvidence.record(projectId, { criterionId: c.id, checkId: null, kind: 'command', result: 'failed', stage: 'default', evidence: detail, by: 'runtime' });
    expect(recorded?.evidence).toMatchObject({ execution });
    expect(rt.roadmapEvidence.verifications(projectId)[0]?.evidence).toMatchObject({ execution });
  });

  it('"Kipróbáltam, működik" confirms every committed criterion under a part at its current version', () => {
    const group = rt.roadmap.createItem({ projectId, parentId: null, title: 'Ügyfelek', committed: true, kind: 'group' }, 't');
    const page = rt.roadmap.createItem({ projectId, parentId: group.id, title: 'Adatlap', committed: true }, 't');
    const idea = rt.roadmap.createItem({ projectId, parentId: group.id, title: 'Export', committed: false }, 't');
    const c1 = rt.roadmap.addCriterion(projectId, page.id, 'A jegyzet megmarad', 't');
    rt.roadmap.addCriterion(projectId, idea.id, 'CSV letölthető', 't');
    expect(rt.roadmapEvidence.confirm(projectId, group.id, rt.roadmap.plan(projectId).version, 'gabor')).toEqual({ confirmed: 1 });
    const [v] = rt.roadmapEvidence.verifications(projectId);
    expect(v).toEqual(expect.objectContaining({ criterionId: c1.id, criterionVersion: 1, kind: 'person', result: 'passed', by: 'gabor' }));
    const snap = roadmapSnapshot(rt, projectId);
    expect(snap.progress.items[page.id]).toEqual(expect.objectContaining({ percent: 100, chip: 'confirmed' }));
    expect(snap.progress.criteria[c1.id]!.state).toBe('confirmed');
    expect(codeOf(() => rt.roadmapEvidence.confirm(projectId, idea.id, rt.roadmap.plan(projectId).version, 'gabor'))).toBe('validation_error');
  });

  it('personal confirmation excludes committed descendants of an idea', () => {
    const group = rt.roadmap.createItem({ projectId, parentId: null, title: 'Release', kind: 'group', committed: true }, 't');
    const included = rt.roadmap.addCriterion(projectId, group.id, 'The current version works', 't');
    const idea = rt.roadmap.createItem({ projectId, parentId: group.id, title: 'Future version', committed: false }, 't');
    const child = rt.roadmap.createItem({ projectId, parentId: idea.id, title: 'Future notes', committed: true }, 't');
    const excluded = rt.roadmap.addCriterion(projectId, child.id, 'The future version works', 't');
    expect(rt.roadmapEvidence.confirm(projectId, group.id, rt.roadmap.plan(projectId).version, 'person')).toEqual({ confirmed: 1 });
    expect(rt.roadmapEvidence.verifications(projectId).map((v) => v.criterionId)).toEqual([included.id]);
    rt.roadmap.updateItem(projectId, idea.id, { committed: true, expectedVersion: idea.version }, 'person');
    expect(roadmapSnapshot(rt, projectId).progress.criteria[excluded.id]!.state).toBe('open');
  });

  it('refuses a personal confirmation after the displayed plan changed', () => {
    const part = rt.roadmap.createItem({ projectId, parentId: null, title: 'Notes', committed: true }, 't');
    const c = rt.roadmap.addCriterion(projectId, part.id, 'Saves a note', 't');
    const displayedVersion = rt.roadmap.plan(projectId).version;
    rt.roadmap.updateCriterion(projectId, c.id, { text: 'Saves a note after reload', expectedVersion: c.version }, 't');
    expect(codeOf(() => rt.roadmapEvidence.confirm(projectId, part.id, displayedVersion, 'person'))).toBe('version_conflict');
    expect(rt.roadmapEvidence.verifications(projectId)).toEqual([]);
  });

  it('an edited criterion stops counting: its text or its weight', () => {
    const page = rt.roadmap.createItem({ projectId, parentId: null, title: 'Adatlap', committed: true }, 't');
    const c = rt.roadmap.addCriterion(projectId, page.id, 'A jegyzet megmarad', 't');
    rt.roadmapEvidence.confirm(projectId, page.id, rt.roadmap.plan(projectId).version, 'gabor');
    rt.roadmap.updateCriterion(projectId, c.id, { weight: 2, weightReason: 'ez a lényeg', expectedVersion: 1 }, 't');
    expect(roadmapSnapshot(rt, projectId).progress.criteria[c.id]!.state).toBe('changed');
  });

  it('records verifications of this project only, and keeps one current check per criterion', () => {
    const page = rt.roadmap.createItem({ projectId, parentId: null, title: 'Adatlap', committed: true }, 't');
    const c = rt.roadmap.addCriterion(projectId, page.id, 'A jegyzet megmarad', 't');
    const first = rt.roadmapEvidence.saveChecks(projectId, [{ criterionId: c.id, kind: 'test', file: 'test/a.test.ts', name: 'keeps the note' }], 'Leo', null, { criterionVersions: { [c.id]: c.version } });
    const second = rt.roadmapEvidence.saveChecks(projectId, [{ criterionId: c.id, kind: 'test', file: 'test/b.test.ts', name: 'keeps it' }], 'Leo', null, { criterionVersions: { [c.id]: c.version } });
    expect(rt.roadmapEvidence.currentChecks(projectId).map((k) => k.id)).toEqual([second[0]!.id]);
    expect(first[0]!.id).not.toBe(second[0]!.id);
    rt.roadmapEvidence.record(projectId, { criterionId: c.id, checkId: second[0]!.id, kind: 'test', result: 'passed', stage: 'default', evidence, by: 'runtime' });
    expect(roadmapSnapshot(rt, projectId).progress.total).toEqual(expect.objectContaining({ percent: 100, verified: 1, count: 1 }));
    expect(codeOf(() => rt.roadmapEvidence.record(projectId, { criterionId: 'nope', checkId: null, kind: 'test', result: 'passed', stage: 'default', evidence, by: 'runtime' }))).toBe('not_found');
    expect(rt.roadmapEvidence.saveChecks('another', [{ criterionId: c.id, kind: 'test', file: 'a', name: 'b' }], 'Leo', null, { criterionVersions: { [c.id]: c.version } })).toEqual([]);
  });

  it('evidence is not the plan: recording one leaves the plan version alone', () => {
    const page = rt.roadmap.createItem({ projectId, parentId: null, title: 'Adatlap', committed: true }, 't');
    const c = rt.roadmap.addCriterion(projectId, page.id, 'A jegyzet megmarad', 't');
    const version = rt.roadmap.plan(projectId).version;
    rt.roadmapEvidence.record(projectId, { criterionId: c.id, checkId: null, kind: 'browser', result: 'failed', stage: 'default', evidence, by: 'runtime' });
    rt.roadmapEvidence.confirm(projectId, page.id, rt.roadmap.plan(projectId).version, 'gabor');
    expect(rt.roadmap.plan(projectId).version).toBe(version);
    const types = (rt.db.prepare("SELECT type FROM events WHERE type LIKE 'roadmap.%' ORDER BY id DESC LIMIT 2").all() as Array<{ type: string }>).map((e) => e.type);
    expect(types).toEqual(['roadmap.confirmed', 'roadmap.verification_recorded']);
  });

  it('an old check cannot prove a criterion edited while the check was running', () => {
    const part = rt.roadmap.createItem({ projectId, parentId: null, title: 'Notes', committed: true }, 't');
    const c = rt.roadmap.addCriterion(projectId, part.id, 'Saves a note', 't');
    const [check] = rt.roadmapEvidence.saveChecks(projectId, [{ criterionId: c.id, kind: 'test', file: 'notes.test.ts', name: 'saves' }], 'Leo', null,
      { criterionVersions: { [c.id]: c.version } });
    rt.roadmap.updateCriterion(projectId, c.id, { text: 'Saves a note after reload', expectedVersion: c.version }, 't');
    const result = rt.roadmapEvidence.record(projectId, { criterionId: c.id, checkId: check!.id, kind: 'test', result: 'passed', stage: 'default', evidence, by: 'runtime' });
    expect(result!.criterionVersion).toBe(1);
    expect(rt.roadmapEvidence.currentChecks(projectId)).toEqual([]);
    expect(roadmapSnapshot(rt, projectId).progress.total.percent).toBe(0);
  });

  it('a check authored before an edit is discarded when its answer arrives after the edit', () => {
    const part = rt.roadmap.createItem({ projectId, parentId: null, title: 'Notes', committed: true }, 't');
    const c = rt.roadmap.addCriterion(projectId, part.id, 'Saves a note', 't');
    rt.roadmap.updateCriterion(projectId, c.id, { text: 'Saves after reload', expectedVersion: c.version }, 't');
    const saved = rt.roadmapEvidence.saveChecks(projectId, [{ criterionId: c.id, kind: 'test', file: 'notes.test.ts', name: 'saves' }], 'Leo', null,
      { criterionVersions: { [c.id]: c.version } });
    expect(saved).toEqual([]);
    expect(rt.roadmapEvidence.currentChecks(projectId)).toEqual([]);
  });

  it('a pending branch check leaves the default check and its proof unchanged', () => {
    const part = rt.roadmap.createItem({ projectId, parentId: null, title: 'Notes', committed: true }, 't');
    const c = rt.roadmap.addCriterion(projectId, part.id, 'Saves a note', 't');
    const def = { criterionId: c.id, kind: 'test' as const, file: 'notes.test.ts', name: 'saves' };
    const [current] = rt.roadmapEvidence.saveChecks(projectId, [def], 'Leo', null, { criterionVersions: { [c.id]: c.version } });
    rt.roadmapEvidence.record(projectId, { criterionId: c.id, checkId: current!.id, kind: 'test', result: 'passed', stage: 'default', evidence, by: 'runtime' });
    const work = rt.workItems.create({ projectId, type: 'task', title: 'New notes UI' }, 't');
    rt.roadmapEvidence.saveChecks(projectId, [{ ...def, name: 'new branch behavior' }], 'Leo', work.id,
      { criterionVersions: { [c.id]: c.version }, commit: 'branch-sha' });
    expect(rt.roadmapEvidence.currentChecks(projectId).map((k) => k.id)).toEqual([current!.id]);
    expect(rt.roadmapEvidence.checksOfWorkItem(projectId, work.id)).toHaveLength(1);
    expect(roadmapSnapshot(rt, projectId).progress.total.percent).toBe(100);
  });

  it('a superseded same-version check cannot overwrite the replacement check result', () => {
    const part = rt.roadmap.createItem({ projectId, parentId: null, title: 'Notes', committed: true }, 't');
    const c = rt.roadmap.addCriterion(projectId, part.id, 'Saves a note', 't');
    const def = { criterionId: c.id, kind: 'test' as const, file: 'notes.test.ts', name: 'saves' };
    const authored = { criterionVersions: { [c.id]: c.version } };
    const [old] = rt.roadmapEvidence.saveChecks(projectId, [def], 'Leo', null, authored);
    const [next] = rt.roadmapEvidence.saveChecks(projectId, [def], 'Leo', null, authored);
    rt.roadmapEvidence.record(projectId, { criterionId: c.id, checkId: next!.id, kind: 'test', result: 'passed', stage: 'default', evidence, by: 'runtime' });
    expect(rt.roadmapEvidence.record(projectId, { criterionId: c.id, checkId: old!.id, kind: 'test', result: 'failed', stage: 'default', evidence, by: 'runtime' })).toBeNull();
    expect(rt.roadmapEvidence.verifications(projectId).map((v) => v.result)).toEqual(['passed']);
  });

  it('upgrading unversioned checks withdraws automatic proof and preserves personal confirmations', () => {
    // A database from before the check versions, upgraded through every migration since, as a real one is.
    const at = migrations.findIndex((migration) => migration.id === '0048_roadmap_check_versions');
    const db = openDatabase(':memory:', { migrations: migrations.slice(0, at) });
    try {
      db.exec(`
        INSERT INTO projects (id, name, repo_path, default_branch, created_at, updated_at) VALUES ('p', 'P', '/p', 'main', '', '');
        INSERT INTO roadmap_items (id, project_id, position, title, created_by, created_at, updated_at) VALUES ('i', 'p', 0, 'I', 't', '', '');
        INSERT INTO roadmap_criteria (id, project_id, item_id, position, text, created_at, updated_at) VALUES ('c', 'p', 'i', 0, 'C', '', '');
        INSERT INTO roadmap_checks (id, project_id, criterion_id, kind, definition, written_by, created_at) VALUES ('k', 'p', 'c', 'test', '{}', 't', '');
        INSERT INTO roadmap_verifications (id, project_id, criterion_id, criterion_version, check_id, kind, result, stage, by, created_at) VALUES
          ('auto', 'p', 'c', 1, 'k', 'test', 'passed', 'default', 'runtime', ''),
          ('human', 'p', 'c', 1, NULL, 'person', 'passed', 'default', 'person', '');
      `);
      expect(migrate(db)).toEqual(migrations.slice(at).map((migration) => migration.id));
      expect(db.prepare('SELECT id FROM roadmap_checks WHERE superseded_at IS NULL').all()).toEqual([]);
      expect(db.prepare('SELECT id FROM roadmap_verifications WHERE invalidated_at IS NULL').all()).toEqual([{ id: 'human' }]);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('upgrades the current-check index without changing existing checks or proof', () => {
    const at = migrations.findIndex((migration) => migration.id === '0084_roadmap_check_batches');
    const db = openDatabase(':memory:', { migrations: migrations.slice(0, at) });
    try {
      db.exec(`
        INSERT INTO projects (id, name, repo_path, default_branch, created_at, updated_at) VALUES ('p', 'P', '/p', 'main', '', '');
        INSERT INTO roadmap_items (id, project_id, position, title, created_by, created_at, updated_at) VALUES ('i', 'p', 0, 'I', 't', '', '');
        INSERT INTO roadmap_criteria (id, project_id, item_id, position, text, created_at, updated_at) VALUES ('c', 'p', 'i', 0, 'C', '', '');
        INSERT INTO roadmap_checks (id, project_id, criterion_id, criterion_version, scope, kind, definition, written_by, created_at)
          VALUES ('k', 'p', 'c', 1, 'default', 'test', '{}', 't', '');
        INSERT INTO roadmap_verifications (id, project_id, criterion_id, criterion_version, check_id, kind, result, stage, by, created_at)
          VALUES ('proof', 'p', 'c', 1, 'k', 'test', 'passed', 'default', 'runtime', '');
      `);
      const beforeChecks = db.prepare('SELECT * FROM roadmap_checks').all();
      const beforeProof = db.prepare('SELECT * FROM roadmap_verifications').all();
      expect(migrate(db, migrations.slice(0, at + 1))).toEqual(['0084_roadmap_check_batches']);
      expect(db.prepare('SELECT * FROM roadmap_checks').all()).toEqual(beforeChecks);
      expect(db.prepare('SELECT * FROM roadmap_verifications').all()).toEqual(beforeProof);
      db.exec(`INSERT INTO roadmap_checks (id, project_id, criterion_id, criterion_version, scope, kind, definition, written_by, created_at)
        VALUES ('k2', 'p', 'c', 1, 'default', 'test', '{}', 't', '');`);
      expect(db.prepare('SELECT id FROM roadmap_checks WHERE superseded_at IS NULL').all()).toHaveLength(2);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      db.close();
    }
  });
});

describe('thumbnails', () => {
  it("a part's check pictures come before its linked work's try-out pictures", () => {
    const page = rt.roadmap.createItem({ projectId, parentId: null, title: 'Adatlap', committed: true }, 't');
    const c = rt.roadmap.addCriterion(projectId, page.id, 'A jegyzet megmarad', 't');
    rt.roadmapEvidence.record(projectId, { criterionId: c.id, checkId: null, kind: 'browser', result: 'passed', stage: 'default', evidence: { ...evidence, pictures: ['pic-1', 'pic-2'] }, by: 'runtime' });
    expect(roadmapSnapshot(rt, projectId).thumbnails[page.id]).toEqual(['pic-1', 'pic-2']);
  });
});
