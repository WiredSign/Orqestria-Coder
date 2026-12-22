import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { Runtime } from '../src/runtime.ts';
import { projectOverview } from '../src/projectOverview.ts';

describe('project overview', () => {
  it('counts completed archived work, excludes deleted/cancelled work and isolates projects', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`CREATE TABLE work_items (project_id TEXT, state TEXT, archived_at TEXT, deleted_at TEXT, updated_at TEXT);
      CREATE TABLE knowledge_documents (project_id TEXT, updated_at TEXT);
      CREATE TABLE executions (project_id TEXT, agent_id TEXT, state TEXT);
      INSERT INTO executions VALUES ('p1','a','running'), ('p1','a','running'), ('p1','b','succeeded');
      INSERT INTO work_items VALUES ('p1','done','2026-10-01',NULL,'2026-10-20'), ('p1','done',NULL,NULL,'2026-10-21'),
      ('p1','failed',NULL,NULL,'2026-10-22'), ('p1','blocked',NULL,NULL,'2026-10-23'),
      ('p1','cancelled',NULL,NULL,'2026-10-24'), ('p1','running',NULL,'2026-10-25','2026-10-25'),
      ('p2','done',NULL,NULL,'2026-10-30');
      INSERT INTO knowledge_documents VALUES ('p1','2026-10-26'), ('p2','2026-10-31');`);
    const agent = {id: 'a', name: 'Orion', avatarUrl: '/a.png', provider: 'codex'};
    const rt = { db, projects: {list: () => [{id: 'p1', name: 'One', updatedAt: '2026-10-01', settings: {pause: {workItemIds: [], at: '2026-10-02'}}}, {id: 'empty', name: 'Empty', updatedAt: '2026-10-01', settings: {}}]},
      knowledge: {goals: (id: string) => id === 'p1' ? {content: 'The real goal'} : null, brief: () => null},
      agents: {listForProject: (id: string) => id === 'p1' ? [agent] : []} } as unknown as Runtime;
    try {
      const [one, empty] = projectOverview(rt);
      expect(one).toMatchObject({id: 'p1', goal: 'The real goal', updatedAt: '2026-10-26', totalCount: 4, doneCount: 2, blockedCount: 2, progressPercent: 50, agents: [agent], paused: true, runningAgentIds: ['a']});
      expect(empty).toMatchObject({id: 'empty', goal: null, totalCount: 0, doneCount: 0, blockedCount: 0, progressPercent: null, agents: [], paused: false, runningAgentIds: []});
    } finally { db.close(); }
  });

  it('uses the unified Roadmap completion percentage when a project has committed Roadmap parts or criteria', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`CREATE TABLE work_items (project_id TEXT, state TEXT, archived_at TEXT, deleted_at TEXT, updated_at TEXT);
      CREATE TABLE knowledge_documents (project_id TEXT, updated_at TEXT);
      CREATE TABLE executions (project_id TEXT, agent_id TEXT, state TEXT);
      INSERT INTO work_items VALUES ('p1','done',NULL,NULL,'2026-11-08'), ('p1','done',NULL,NULL,'2026-11-08'), ('p1','running',NULL,NULL,'2026-11-08');
      INSERT INTO work_items VALUES ('p2','done',NULL,NULL,'2026-11-08');`);
    const item1 = { id: 'i1', projectId: 'p1', parentId: null, position: 0, title: 'Tárhely', description: '', kind: 'page' as const, route: null, committed: true, origin: 'person' as const, sources: [], createdBy: 't', version: 1, createdAt: '', updatedAt: '', archivedAt: null };
    const item2 = { id: 'i2', projectId: 'p1', parentId: null, position: 1, title: 'Felméretlen', description: '', kind: 'page' as const, route: null, committed: true, origin: 'person' as const, sources: [], createdBy: 't', version: 1, createdAt: '', updatedAt: '', archivedAt: null };
    const itemP2 = { ...item1, id: 'i3', projectId: 'p2' };
    const criteria = Array.from({ length: 79 }, (_, idx) => ({
      id: `c${idx + 1}`, projectId: 'p1', itemId: 'i1', position: idx, text: `Feltétel ${idx + 1}`, weight: 1, weightReason: '', version: 1, createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z',
    }));
    const verifications = criteria.slice(0, 3).map((c, idx) => ({
      id: `v${idx + 1}`, projectId: 'p1', criterionId: c.id, criterionVersion: 1, checkId: 'k', kind: 'command' as const, result: 'passed' as const, stage: 'default' as const,
      evidence: { log: [], pictures: [], failedStep: null, reason: null, commit: null, workItemId: null }, by: 'runtime', createdAt: '2026-11-08T00:00:00Z',
    }));
    const rt = {
      db,
      projects: { list: () => [{ id: 'p1', name: 'Ugyfelkapu', updatedAt: '2026-11-08', settings: {} }, { id: 'p2', name: 'Unassessed', updatedAt: '2026-11-08', settings: {} }] },
      knowledge: { goals: () => null, brief: () => null },
      agents: { listForProject: () => [] },
      roadmap: {
        items: (id: string) => (id === 'p1' ? [item1, item2] : [itemP2]),
        criteria: (id: string) => (id === 'p1' ? criteria : []),
        links: () => [],
      },
      roadmapEvidence: {
        verifications: (id: string) => (id === 'p1' ? verifications : []),
        currentChecks: (id: string) => id === 'p1' ? criteria.slice(0, 3).map(c => ({
          id: 'k', projectId: 'p1', criterionId: c.id, criterionVersion: c.version, scope: 'default', workItemId: null,
        })) : [],
      },
    } as unknown as Runtime;
    try {
      const [p1, p2] = projectOverview(rt);
      expect(p1).toMatchObject({ id: 'p1', doneCount: 3, totalCount: 79, progressPercent: 3 });
      expect(p2).toMatchObject({ id: 'p2', doneCount: 0, totalCount: 1, progressPercent: 0 });
    } finally { db.close(); }
  });
});
