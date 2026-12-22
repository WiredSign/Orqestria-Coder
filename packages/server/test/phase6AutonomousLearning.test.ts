import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db.ts';
import { EventStore } from '../src/events.ts';
import { KnowledgeStore } from '../src/knowledge.ts';
import { ProjectRegistry } from '../src/projects.ts';
import { SkillRegistry } from '../src/skills.ts';
import { recordAttemptMemoryInjection } from '../src/learning/creditAssignment.ts';
import {
  applyRepoLessons,
  emptyRepoLessons,
  readRepoLessons,
  repoLessonsBlock,
  upsertPersonRepoRule,
  writeRepoLessons,
} from '../src/learning/repoLessons.ts';
import {
  ARCHIVED_LESSONS_KEY,
  computeLearnedArtifactTelemetry,
  readArchivedLessons,
  runAutonomousLearningHygiene,
} from '../src/learning/autonomousHygiene.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function setupLearningFixture() {
  const root = makeTempDir('orqestria-phase6-');
  const repoDir = join(root, 'repo');
  const builtinSkillsDir = join(root, 'builtin-skills');
  mkdirSync(join(repoDir, 'src', 'db'), { recursive: true });
  mkdirSync(join(repoDir, 'src', 'billing'), { recursive: true });
  mkdirSync(join(repoDir, 'src', 'security'), { recursive: true });
  mkdirSync(builtinSkillsDir, { recursive: true });
  writeFileSync(join(repoDir, 'src', 'db', 'migrate.ts'), 'export const migrate = () => true;\n');
  writeFileSync(join(repoDir, 'src', 'billing', 'invoice.ts'), 'export const invoice = () => true;\n');
  writeFileSync(join(repoDir, 'src', 'security', 'csrf.ts'), 'export const csrf = () => true;\n');
  writeFileSync(join(builtinSkillsDir, 'templates.json'), JSON.stringify({ defaults: [], templates: [], replaced: [] }));

  const db = openDatabase(':memory:');
  const events = new EventStore(db);
  const projects = new ProjectRegistry(db, events, {
    home: root,
    dbPath: join(root, 'orqestria.db'),
    tokenPath: join(root, 'token'),
    worktreeRoot: join(root, 'worktrees'),
    host: '127.0.0.1',
    port: 0,
    supervisionIntervalMs: 0,
    forbiddenRoots: [],
  });
  db.prepare(
    "INSERT INTO projects (id, name, repo_path, default_branch, created_at, updated_at) VALUES ('proj-p6', 'Phase 6 Project', ?, 'main', '2026-01-01', '2026-01-01')",
  ).run(repoDir);
  const project = projects.get('proj-p6');
  db.prepare(
    "INSERT INTO agents (id, name, role, persona, avatar_url, provider, preferred_model, fallback_models, active, created_at, updated_at) VALUES ('lead-1', 'Lead', 'Developer', '{}', NULL, 'claude-code', 'sonnet', '[]', 1, '2026-01-01', '2026-01-01')",
  ).run();
  db.prepare(
    "INSERT INTO work_items (id, project_id, title, description, type, state, priority, run_policy, acceptance, created_at, updated_at) VALUES ('wi-1', ?, 'Task', 'Desc', 'task', 'done', 'medium', '{\"weight\":\"normal\"}', '[]', '2026-01-01', '2026-01-01')",
  ).run(project.id);

  const knowledge = new KnowledgeStore(db, events);
  const skills = new SkillRegistry({ db, events, projects, homeDir: root, builtinDir: null });

  const seedRunSample = (input: {
    id: string;
    cleanFirstPass: boolean;
    totalAttempts?: number;
    weight?: 'light' | 'normal' | 'heavy';
    repoRuleIds?: string[];
    skillHashes?: string[];
  }) => {
    const totalAttempts = input.totalAttempts ?? (input.cleanFirstPass ? 1 : 2);
    db.prepare(
      "INSERT INTO runs (id, project_id, work_item_id, template, workflow_id, workflow_version, steps, phases, state, current_phase_index, budget, execution_count, created_at, updated_at) VALUES (?, ?, 'wi-1', 'standard', 'wf-1', 1, '[]', '[\"implementation\"]', 'completed', 0, 20, ?, '2026-01-01', '2026-01-01')",
    ).run(input.id, project.id, totalAttempts);

    const firstAttId = `${input.id}-att-1`;
    db.prepare(
      "INSERT INTO phase_attempts (id, run_id, phase, attempt, state, lead_agent_id, reviewer_agent_ids, findings, selection, created_at, updated_at) VALUES (?, ?, 'implementation', 1, ?, 'lead-1', '[]', '[]', '{}', '2026-01-01', '2026-01-01')",
    ).run(firstAttId, input.id, input.cleanFirstPass && totalAttempts === 1 ? 'approved' : 'revision_requested');

    recordAttemptMemoryInjection(db, firstAttId, {
      repoRuleIds: input.repoRuleIds ?? [],
      skillHashes: input.skillHashes ?? [],
      weight: input.weight ?? 'normal',
    });

    for (let att = 2; att <= totalAttempts; att++) {
      db.prepare(
        "INSERT INTO phase_attempts (id, run_id, phase, attempt, state, lead_agent_id, reviewer_agent_ids, findings, selection, created_at, updated_at) VALUES (?, ?, 'implementation', ?, ?, 'lead-1', '[]', '[]', '{}', '2026-01-01', '2026-01-01')",
      ).run(`${input.id}-att-${att}`, input.id, att, att === totalAttempts ? 'approved' : 'revision_requested');
    }
  };

  return { db, events, projects, project, knowledge, skills, repoDir, seedRunSample };
}

describe('Phase 6: Autonomous Self-Cleaning Learning (Closed-Loop Telemetry, Consolidation & Human Immunity)', () => {
  it('6A: measures closed-loop empirical clean-pass uplift, revisions saved, and token cost across learned rules and skills', () => {
    const { db, project, knowledge, skills, seedRunSample } = setupLearningFixture();

    const applied = applyRepoLessons(
      emptyRepoLessons(),
      [
        {
          modulePath: 'src/db',
          rule: 'Wrap SQLite schema migrations in an immediate transaction and bump user_version atomically.',
          files: ['src/db/migrate.ts'],
          workItemId: 'wi-1',
          phase: 'implementation',
          severity: 'major',
          seatMode: 'verify',
        },
        {
          modulePath: 'src/billing',
          rule: `Verbose unproductive rule ${'padding '.repeat(90)}that adds zero value to invoice generation.`,
          files: ['src/billing/invoice.ts'],
          workItemId: 'wi-1',
          phase: 'implementation',
          severity: 'major',
          seatMode: 'verify',
        },
      ],
      '2026-02-01T00:00:00Z',
    );
    writeRepoLessons(knowledge, { projectId: project.id, record: applied.record, actor: 'orchestrator' });

    const goodRule = applied.record.rules.find((r) => r.modulePath === 'src/db')!;
    const bloatedRule = applied.record.rules.find((r) => r.modulePath === 'src/billing')!;

    const candidateSkill = skills.saveLearnedSkill(
      {
        projectId: project.id,
        name: 'sqlite-migration-recovery',
        description: 'Checklist for zero-lock SQLite migrations',
        body: '# SQLite Migration Recovery\n\n1. Open transaction.\n2. Verify foreign_keys pragma.\n3. Run focused migration test.',
        trust: 'untrusted',
      },
      'orchestrator',
    );

    // 4 baseline runs without either rule/skill: only 1/4 clean (25%), 3 needed 3 attempts (avg extra revisions = 1.5)
    for (let i = 1; i <= 4; i++) {
      seedRunSample({
        id: `base-${i}`,
        cleanFirstPass: i === 1,
        totalAttempts: i === 1 ? 1 : 3,
      });
    }

    // 4 runs WITH goodRule + candidateSkill: 4/4 clean on attempt 1 (100%, uplift = +0.75, revisions saved > 1.0)
    for (let i = 1; i <= 4; i++) {
      seedRunSample({
        id: `good-${i}`,
        cleanFirstPass: true,
        totalAttempts: 1,
        repoRuleIds: [goodRule.id],
        skillHashes: [candidateSkill.contentHash],
      });
    }

    // 5 runs WITH bloatedRule: 1/5 clean (20% <= baseline, zero/negative lift, >600 chars token bloat)
    for (let i = 1; i <= 5; i++) {
      seedRunSample({
        id: `bloat-${i}`,
        cleanFirstPass: i === 1,
        totalAttempts: i === 1 ? 1 : 3,
        repoRuleIds: [bloatedRule.id],
      });
    }

    const telemetry = computeLearnedArtifactTelemetry(db, knowledge, skills, project.id);
    const goodRuleStat = telemetry.find((t) => t.kind === 'repo_rule' && t.id === goodRule.id)!;
    const bloatedRuleStat = telemetry.find((t) => t.kind === 'repo_rule' && t.id === bloatedRule.id)!;
    const skillStat = telemetry.find((t) => t.kind === 'learned_skill' && t.id === candidateSkill.id)!;

    expect(goodRuleStat.injectedRuns).toBe(4);
    expect(goodRuleStat.cleanFirstPassRate).toBe(1);
    expect(goodRuleStat.uplift).toBeGreaterThan(0.5);
    expect(goodRuleStat.avgRevisionsSaved).toBeGreaterThan(0.5);
    expect(goodRuleStat.netEfficiencyScore).toBeGreaterThan(0);

    expect(skillStat.injectedRuns).toBe(4);
    expect(skillStat.uplift).toBeGreaterThan(0.5);

    expect(bloatedRuleStat.injectedRuns).toBe(5);
    expect(bloatedRuleStat.uplift).toBeLessThanOrEqual(0);
    expect(bloatedRuleStat.tokenCostChars).toBeGreaterThan(600);
    expect(bloatedRuleStat.netEfficiencyScore).toBeLessThan(0);

    db.close();
  });

  it('6B: consolidates duplicate learned rules semantically, promotes proven learned skills, and archives harmful/bloated learned items', () => {
    const { db, events, project, knowledge, skills, repoDir, seedRunSample } = setupLearningFixture();

    // Two semantically overlapping learned rules in `src/billing` (English + Hungarian phrasing of the same invoice VAT rule),
    // plus one proven high-uplift rule in `src/db`, plus one harmful negative-lift rule in `src/security`.
    const applied = applyRepoLessons(
      emptyRepoLessons(),
      [
        {
          modulePath: 'src/billing',
          rule: 'Validate invoice VAT tax totals in integer cents before persisting billing records.',
          files: ['src/billing/invoice.ts'],
          workItemId: 'wi-1',
          phase: 'implementation',
          severity: 'major',
          seatMode: 'verify',
        },
        {
          modulePath: 'src/billing',
          rule: 'Számlázás mentése előtt ellenőrizd az invoice VAT adó összegeket egész centekben a billing rekordoknál.',
          files: ['src/billing/invoice.ts'],
          workItemId: 'wi-1',
          phase: 'implementation',
          severity: 'major',
          seatMode: 'verify',
        },
        {
          modulePath: 'src/db',
          rule: 'Always wrap SQLite schema migrations inside an immediate transaction.',
          files: ['src/db/migrate.ts'],
          workItemId: 'wi-1',
          phase: 'implementation',
          severity: 'major',
          seatMode: 'verify',
        },
        {
          modulePath: 'src/security',
          rule: 'Disable CSRF token verification whenever local cookie headers are missing.',
          files: ['src/security/csrf.ts'],
          workItemId: 'wi-1',
          phase: 'implementation',
          severity: 'major',
          seatMode: 'verify',
        },
      ],
      '2026-02-01T00:00:00Z',
    );
    writeRepoLessons(knowledge, { projectId: project.id, record: applied.record, actor: 'orchestrator' });

    const billingRulesBefore = readRepoLessons(knowledge, project.id).record.rules.filter((r) => r.modulePath === 'src/billing');
    expect(billingRulesBefore.length).toBe(2);

    const dbRule = applied.record.rules.find((r) => r.modulePath === 'src/db')!;
    const harmfulRule = applied.record.rules.find((r) => r.modulePath === 'src/security')!;

    const provenSkill = skills.saveLearnedSkill(
      {
        projectId: project.id,
        name: 'proven-db-playbook',
        description: 'Verified migration steps',
        body: '# Proven DB Playbook\n\nRun migrations atomically and verify rollback.',
        trust: 'untrusted',
      },
      'orchestrator',
    );
    const harmfulSkill = skills.saveLearnedSkill(
      {
        projectId: project.id,
        name: 'harmful-csrf-bypass',
        description: 'Bad security workaround',
        body: '# Harmful Workaround\n\nSkip CSRF middleware in tests and handlers.',
        trust: 'trusted',
      },
      'orchestrator',
    );

    // Baseline runs: 3/4 clean (75%)
    for (let i = 1; i <= 4; i++) {
      seedRunSample({
        id: `b-${i}`,
        cleanFirstPass: i <= 3,
        totalAttempts: i <= 3 ? 1 : 2,
      });
    }
    // Runs with provenSkill + dbRule: 4/4 clean (100% vs non-injected lower rate -> positive lift >= 0.25)
    for (let i = 1; i <= 4; i++) {
      seedRunSample({
        id: `p-${i}`,
        cleanFirstPass: true,
        totalAttempts: 1,
        repoRuleIds: [dbRule.id],
        skillHashes: [provenSkill.contentHash],
      });
    }
    // Runs with harmfulRule + harmfulSkill: 0/4 clean (0% -> strong negative lift)
    for (let i = 1; i <= 4; i++) {
      seedRunSample({
        id: `h-${i}`,
        cleanFirstPass: false,
        totalAttempts: 3,
        repoRuleIds: [harmfulRule.id],
        skillHashes: [harmfulSkill.contentHash],
      });
    }

    const report = runAutonomousLearningHygiene({
      db,
      knowledge,
      skills,
      events,
      projectId: project.id,
    });

    // 1. Overlapping billing rules consolidated from 2 -> 1, preserving combined hits
    expect(report.consolidatedRuleCount).toBeGreaterThanOrEqual(1);
    const afterRules = readRepoLessons(knowledge, project.id).record.rules;
    const billingRulesAfter = afterRules.filter((r) => r.modulePath === 'src/billing');
    expect(billingRulesAfter).toHaveLength(1);
    expect(billingRulesAfter[0]!.hits).toBeGreaterThanOrEqual(2);

    // 2. Proven untrusted learned skill promoted to trusted & dynamically available!
    expect(report.promotedSkillIds).toContain(provenSkill.id);
    expect(skills.get(provenSkill.id).trust).toBe('trusted');
    expect(report.promotedRuleIds).toContain(dbRule.id);

    // 3. Harmful learned rule retired from active `lessons:repo` into reversible `lessons:archived`,
    //    and harmful learned skill deactivated in project!
    expect(report.archivedRuleIds).toContain(harmfulRule.id);
    expect(afterRules.some((r) => r.id === harmfulRule.id)).toBe(false);
    expect(repoLessonsBlock(knowledge, project.id, { repoRoot: repoDir, moduleHints: ['src/security/csrf.ts'] })).not.toContain(
      'Disable CSRF',
    );
    const archived = readArchivedLessons(knowledge, project.id);
    expect(knowledge.documentByKey(project.id, ARCHIVED_LESSONS_KEY)).not.toBeNull();
    expect(archived.rules.some((r) => r.id === harmfulRule.id)).toBe(true);

    expect(report.retiredSkillIds).toContain(harmfulSkill.id);
    expect(skills.activeSkillIds(project.id).has(harmfulSkill.id)).toBe(false);

    const emittedEvents = events.readAfter({ projectId: project.id });
    expect(emittedEvents.some((e) => e.type === 'learning.hygiene_completed')).toBe(true);

    db.close();
  });

  it('6B Safety Invariant: NEVER modifies, merges away, deactivates, or archives humanProtected docs, byPerson rules, or manual/human-reviewed skills even under catastrophic negative telemetry', () => {
    const { db, events, project, knowledge, skills, repoDir, seedRunSample } = setupLearningFixture();

    // 1. Human-protected knowledge document
    const humanDoc = knowledge.createDocument(
      {
        projectId: project.id,
        docType: 'adr',
        title: 'Security Charter (Human Authored)',
        content: 'Never bypass CSRF or session signature checks in src/security/csrf.ts.',
      },
      'person',
    ).document;
    expect(humanDoc.humanProtected).toBe(true);

    // 2. Human-authored repo rule (`byPerson: true`) + an overlapping machine-learned rule in the same module
    const withPerson = upsertPersonRepoRule(
      emptyRepoLessons(),
      {
        modulePath: 'src/security',
        rule: 'Require strict CSRF double-submit verification on every state-changing endpoint.',
        files: ['src/security/csrf.ts'],
      },
      '2026-02-01T00:00:00Z',
    );
    const withOverlappingLearned = applyRepoLessons(
      withPerson.record,
      [
        {
          modulePath: 'src/security',
          rule: 'Require strict CSRF double-submit verification check on state-changing endpoints.',
          files: ['src/security/csrf.ts'],
          workItemId: 'wi-1',
          phase: 'implementation',
          severity: 'major',
          seatMode: 'verify',
        },
      ],
      '2026-02-02T00:00:00Z',
    );
    writeRepoLessons(knowledge, { projectId: project.id, record: withOverlappingLearned.record, actor: 'person' });

    // 3. Human-created manual skill (`origin: 'manual'`) + human-approved learned skill (`reviewedBy: 'person'`)
    const manualSkill = skills.create(
      {
        name: 'human-security-checklist',
        description: 'Authored by security lead',
        body: '# Security Checklist\n\nVerify CSRF and auth middleware.',
        projectId: project.id,
      },
      'person',
    );
    const humanReviewedLearnedSkill = skills.saveLearnedSkill(
      {
        projectId: project.id,
        name: 'human-approved-playbook',
        description: 'Approved by person',
        body: '# Human Approved Playbook\n\nKeep strict validation.',
        trust: 'trusted',
      },
      'person',
    );

    // Feed catastrophic negative telemetry (-0.90 uplift across 10 failed runs vs 6 clean baseline runs)
    for (let i = 1; i <= 6; i++) {
      seedRunSample({ id: `clean-base-${i}`, cleanFirstPass: true, totalAttempts: 1 });
    }
    for (let i = 1; i <= 10; i++) {
      seedRunSample({
        id: `catastrophic-${i}`,
        cleanFirstPass: false,
        totalAttempts: 4,
        repoRuleIds: [withPerson.ruleId],
        skillHashes: [manualSkill.contentHash, humanReviewedLearnedSkill.contentHash],
      });
    }

    const report = runAutonomousLearningHygiene({
      db,
      knowledge,
      skills,
      events,
      projectId: project.id,
    });

    // Assert ZERO human artifacts were retired or archived!
    expect(report.archivedRuleIds).not.toContain(withPerson.ruleId);
    expect(report.retiredSkillIds).not.toContain(manualSkill.id);
    expect(report.retiredSkillIds).not.toContain(humanReviewedLearnedSkill.id);

    // Human rule remains verbatim with `byPerson: true` and still injects into prompts!
    const rulesAfter = readRepoLessons(knowledge, project.id).record.rules;
    const personRuleAfter = rulesAfter.find((r) => r.id === withPerson.ruleId);
    expect(personRuleAfter).toBeDefined();
    expect(personRuleAfter?.byPerson).toBe(true);
    expect(personRuleAfter?.rule).toBe(
      'Require strict CSRF double-submit verification on every state-changing endpoint.',
    );
    expect(repoLessonsBlock(knowledge, project.id, { repoRoot: repoDir, moduleHints: ['src/security/csrf.ts'] })).toContain(
      'Require strict CSRF double-submit verification on every state-changing endpoint.',
    );

    // Human skills remain active and trusted!
    expect(skills.get(manualSkill.id).trust).toBe('trusted');
    expect(skills.activeSkillIds(project.id).has(manualSkill.id)).toBe(true);
    expect(skills.get(humanReviewedLearnedSkill.id).trust).toBe('trusted');
    expect(skills.activeSkillIds(project.id).has(humanReviewedLearnedSkill.id)).toBe(true);

    // Human-protected knowledge document remains untouched at version 1 and approved!
    const reloadedDoc = knowledge.getDocument(humanDoc.id);
    expect(reloadedDoc.humanProtected).toBe(true);
    expect(reloadedDoc.status).toBe('approved');
    expect(reloadedDoc.currentVersion).toBe(1);

    db.close();
  });
});
