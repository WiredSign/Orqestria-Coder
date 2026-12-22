import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { probeAgentIsolation } from '@orqestria/providers';
import { ProviderProbeRunner } from '../src/execution/providerProbe.ts';
import { openDatabase } from '../src/db.ts';
import { EventStore } from '../src/events.ts';
import { KnowledgeStore } from '../src/knowledge.ts';
import { computeEmpiricalTierCalibration } from '../src/learning/banditRouter.ts';
import {
  evaluateAndQuarantineMemory,
  isMemoryQuarantined,
  recordAttemptMemoryInjection,
} from '../src/learning/creditAssignment.ts';
import {
  emptyRepoLessons,
  repoLessonsBlock,
  upsertPersonRepoRule,
  writeRepoLessons,
} from '../src/learning/repoLessons.ts';
import { selectTaskModel } from '../src/modelSelection.ts';
import { deriveBiTemporalFacts, leadMemorySnapshot, type LeadEpisode } from '../src/projectLeadMemory.ts';
import { ProjectRegistry } from '../src/projects.ts';
import { SkillRegistry } from '../src/skills.ts';
import {
  findCommutativityCollision,
  predictWorkItemFootprint,
  probeLiveSiblingMergeTree,
} from '../src/workflow/commutativity.ts';
import { analyzeDiffCoupling, computeTemporalCoChange } from '../src/workflow/couplingGraph.ts';
import { extractAddedBehavioralMutants, formatMutationEvidenceBlock, runDifferentialMutationProbe } from '../src/workflow/mutationGate.ts';
import { discoverReuse } from '../src/workflow/reuse.ts';
import { assignReviewerSeats, reviewerMissCorrelations } from '../src/workflow/seats.ts';
import {
  compareTournamentCandidates,
  shouldRunSpeculativeTournament,
  type TournamentCandidateMetrics,
} from '../src/workflow/speculativeTournament.ts';
import { buildReviewerPrompt } from '../src/workflow/prompts.ts';
import { PHASES } from '../src/workflow/templates.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const tempDirs: string[] = [];

function makeTempGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'orq-moonshot-'));
  tempDirs.push(dir);
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Orqestria Test'], { cwd: dir });
  return dir;
}

function seedAgent(db: ReturnType<typeof openDatabase>, id: string, provider: string = 'claude-code'): void {
  db.prepare(
    "INSERT INTO agents (id, name, role, persona, avatar_url, provider, preferred_model, fallback_models, active, created_at, updated_at) VALUES (?, ?, 'Engineer', '{}', NULL, ?, 'm', '[]', 1, '2026-01-01', '2026-01-01')",
  ).run(id, id, provider);
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    cleanup(dir);
  }
});

describe('Moonshot #1: Differential Micro-Mutation Verification Gate', () => {
  const probeFixture = () => {
    const repo = makeTempGitRepo();
    mkdirSync(join(repo, 'packages/storage'), { recursive: true });
    mkdirSync(join(repo, 'packages/ui'), { recursive: true });
    const source = 'export const canStore = (size, enabled) => {\n  if (enabled === false) return false;\n  return size <= 100;\n};\n';
    writeFileSync(join(repo, 'packages/storage/quota.js'), source);
    writeFileSync(join(repo, 'packages/ui/view.test.js'), "import assert from 'node:assert/strict';\nassert.equal('Panel'.toLowerCase(), 'panel');\n");
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'storage and UI scopes'], { cwd: repo });
    const checkedCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    const patch = execFileSync('git', ['show', '--format=', checkedCommit], { cwd: repo, encoding: 'utf8' });
    const worktreeRoot = mkdtempSync(join(tmpdir(), 'orq-mutation-contract-'));
    tempDirs.push(worktreeRoot);
    return { source, input: { repoPath: repo, worktreeRoot, projectId: 'scope-test', checkedCommit, patch, testArgv: [process.execPath, 'packages/ui/view.test.js'], baselineDurationMs: 250 } };
  };

  it('reports a monorepo scoped command without turning unrelated survivors into a mandatory code revision', async () => {
    const { input } = probeFixture();
    const result = await runDifferentialMutationProbe(input);
    expect(result.probed).toBe(2);
    expect(result.killed).toBe(0);
    expect(result).not.toHaveProperty('shouldReviseLead');
    expect(result).not.toHaveProperty('findings');
    const longOutput = 'Detailed successful process output. '.repeat(200);
    result.baseline!.stdout = longOutput;
    for (const observation of result.observations) observation.execution.stdout = longOutput;
    const report = formatMutationEvidenceBlock(result);
    expect(report).toContain('packages/ui/view.test.js');
    expect(report).toContain('packages/storage/quota.js');
    expect(report).toContain('scope');
    expect(report).not.toContain(longOutput);
    expect(report!.length).toBeLessThan(2500);
    expect(result.baseline!.stdout).toBe(longOutput);
  });

  it('places proven generated verification tools from the live worktree in the isolated mutation checkout', async () => {
    const { input, source } = probeFixture();
    writeFileSync(join(input.repoPath, '.gitignore'), '.tooling/\n');
    execFileSync('git', ['add', '.gitignore'], { cwd: input.repoPath });
    execFileSync('git', ['commit', '-m', 'ignore generated verification tools'], { cwd: input.repoPath });
    input.checkedCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: input.repoPath, encoding: 'utf8' }).trim();
    const liveWorktreePath = join(input.worktreeRoot, 'live');
    execFileSync('git', ['worktree', 'add', '--detach', liveWorktreePath, input.checkedCommit], { cwd: input.repoPath });
    mkdirSync(join(liveWorktreePath, '.tooling'));
    writeFileSync(join(liveWorktreePath, '.tooling', 'verify.mjs'), "import assert from 'node:assert/strict';\nimport { canStore } from '../packages/storage/quota.js';\nassert.equal(canStore(100, true), true);\n");
    const result = await runDifferentialMutationProbe({ ...input, liveWorktreePath,
      testArgv: [process.execPath, join(liveWorktreePath, '.tooling', 'verify.mjs')] });
    expect(result.baseline, result.baseline?.stderr).toMatchObject({ state: 'completed', exitCode: 0 });
    expect(result.killed).toBe(2);
    expect(result.observations.every(observation => observation.control?.exitCode === 0)).toBe(true);
    expect(readFileSync(join(liveWorktreePath, 'packages/storage/quota.js'), 'utf8')).toBe(source);
  });

  it('runs isolated storage HTTP checks against their own server for baseline, mutation and restored control', async (context) => {
    const isolation = await probeAgentIsolation();
    if (!isolation.supported) { context.skip(`OS isolation unavailable: ${isolation.reason}`); return; }
    const { input } = probeFixture();
    writeFileSync(join(input.repoPath, 'packages/ui/view.test.js'), `import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { canStore } from '../storage/quota.js';
const server = createServer((_req, res) => res.end(String(canStore(100, true))));
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
try {
  const response = await fetch('http://127.0.0.1:' + server.address().port);
  assert.equal(await response.text(), 'true');
} finally { await new Promise(resolve => server.close(resolve)); }
`);
    execFileSync('git', ['add', '.'], { cwd: input.repoPath });
    execFileSync('git', ['commit', '-m', 'exercise storage through a local service'], { cwd: input.repoPath });
    input.checkedCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: input.repoPath, encoding: 'utf8' }).trim();
    const home = join(input.worktreeRoot, 'runtime-home'), owner = join(input.worktreeRoot, 'owner');
    mkdirSync(home); mkdirSync(owner);
    const runner = new ProviderProbeRunner({ home, originalHome: owner });
    const result = await runDifferentialMutationProbe({ ...input, runProgram: runner.runProgram });
    expect(result.baseline, result.baseline?.stdout + '\n' + result.baseline?.stderr).toMatchObject({ state: 'completed', exitCode: 0 });
    expect(result.killed).toBe(2);
    expect(result.observations.every(observation => observation.control?.exitCode === 0)).toBe(true);
  });

  it('does not call mutants killed when the unchanged isolated baseline fails', async () => {
    const { input } = probeFixture();
    const result = await runDifferentialMutationProbe({ ...input, runProgram: async () => ({ exitCode: 1, signal: null, timedOut: false, cancelled: false, pgid: 123, durationMs: 5, stdout: '', stderr: 'The isolated fixture is unavailable', truncated: false }) });
    expect(result.killed).toBe(0);
    expect(result.probed).toBe(0);
    expect(formatMutationEvidenceBlock(result)).toContain('inconclusive');
  });

  it.each(['stdout', 'stderr', 'exception'] as const)('marks locally shortened %s in the execution receipt', async output => {
    const { input } = probeFixture();
    const detail = 'x'.repeat(2500);
    const result = await runDifferentialMutationProbe({ ...input, runProgram: async () => {
      if (output === 'exception') throw new Error(detail);
      return { exitCode: 0, signal: null, timedOut: false, cancelled: false, pgid: 123, durationMs: 5,
        stdout: output === 'stdout' ? detail : '', stderr: output === 'stderr' ? detail : '', truncated: false };
    } });
    expect(result.baseline?.truncated).toBe(true);
    expect(result.baseline?.[output === 'stdout' ? 'stdout' : 'stderr']).toHaveLength(2000);
    expect(result.killed).toBe(0);
    expect(result.baseline?.state).toBe(output === 'exception' ? 'uncertain' : 'completed');
  });

  it.each(['timeout', 'cancelled', 'not_started', 'unavailable'] as const)('keeps a %s mutant execution inconclusive', async state => {
    const { input, source } = probeFixture();
    const result = await runDifferentialMutationProbe({ ...input, runProgram: async (_cmd, _args, options) => {
      const original = readFileSync(join(options.cwd, 'packages/storage/quota.js'), 'utf8') === source;
      return { exitCode: original ? 0 : state === 'not_started' ? null : state === 'unavailable' ? 127 : 1,
        signal: null, timedOut: !original && state === 'timeout', cancelled: !original && state === 'cancelled',
        ...(original || state !== 'not_started' ? { pgid: 123 } : {}), durationMs: 5, stdout: '', stderr: '', truncated: false };
    } });
    expect(result.killed).toBe(0);
    expect(formatMutationEvidenceBlock(result)).toContain('inconclusive');
  });

  it('does not attribute a stateful test failure to a mutation when restored source also fails', async () => {
    const { input } = probeFixture();
    let calls = 0;
    const result = await runDifferentialMutationProbe({ ...input, runProgram: async () => ({ exitCode: ++calls === 1 ? 0 : 1,
      signal: null, timedOut: false, cancelled: false, pgid: 123, durationMs: 5, stdout: '', stderr: 'Fixture state changed', truncated: false }) });
    expect(calls).toBe(3);
    expect(result.baseline).toMatchObject({ state: 'completed', exitCode: 0 });
    expect(result.killed).toBe(0);
    expect(result.inconclusive).toBe(1);
    expect(result.observations[0]).toMatchObject({ outcome: 'inconclusive', execution: { exitCode: 1 }, control: { exitCode: 1 } });
  });

  it('extracts behavioral mutants only from added production code, ignoring comments, strings, and test files', () => {
    const patch = [
      'diff --git a/src/tax/brackets.ts b/src/tax/brackets.ts',
      '--- a/src/tax/brackets.ts',
      '+++ b/src/tax/brackets.ts',
      '@@ -1,2 +1,7 @@',
      ' export function calculateDuty(amount: number, exempt: boolean): number {',
      '+  // if (amount <= 0 && exempt === true) do not mutate comments',
      '+  const label = "amount <= 100 && exempt === false";',
      '+  if (exempt === true) return 0;',
      '+  if (amount <= 1000) return amount * 0.05;',
      '   return amount * 0.2;',
      ' }',
      'diff --git a/src/tax/brackets.test.ts b/src/tax/brackets.test.ts',
      '--- a/src/tax/brackets.test.ts',
      '+++ b/src/tax/brackets.test.ts',
      '@@ -1,1 +1,3 @@',
      '+  if (1 <= 2 && true === true) {}',
    ].join('\n');

    const fileMap = new Map<string, string>([
      [
        'src/tax/brackets.ts',
        [
          'export function calculateDuty(amount: number, exempt: boolean): number {',
          '  // if (amount <= 0 && exempt === true) do not mutate comments',
          '  const label = "amount <= 100 && exempt === false";',
          '  if (exempt === true) return 0;',
          '  if (amount <= 1000) return amount * 0.05;',
          '  return amount * 0.2;',
          '}',
        ].join('\n'),
      ],
    ]);

    const mutants = extractAddedBehavioralMutants(patch, (path) => fileMap.get(path) ?? null);
    expect(mutants.length).toBeGreaterThanOrEqual(2);
    expect(mutants.every((m) => m.file === 'src/tax/brackets.ts')).toBe(true);
    expect(mutants.some((m) => m.line === 4 && m.originalOp === '===' && m.mutatedOp === '!==')).toBe(true);
    expect(mutants.some((m) => m.line === 5 && m.originalOp === '<=' && m.mutatedOp === '<')).toBe(true);
  });

  it('reports weak and discriminating test outcomes with controls without touching the live worktree', async () => {
    const repo = makeTempGitRepo();
    mkdirSync(join(repo, 'src/billing'), { recursive: true });
    const prodFile = join(repo, 'src/billing/vat.js');
    const testFile = join(repo, 'src/billing/vat.test.js');
    const prodContent = [
      'export function computeVat(net, zeroRated) {',
      '  if (zeroRated === true) return 0;',
      '  if (net <= 500) return net * 0.1;',
      '  return net * 0.27;',
      '}',
      '',
    ].join('\n');
    // Vacuous test: runs code and asserts typeof === 'number', stays green even when branches flip!
    const vacuousTest = [
      "import assert from 'node:assert/strict';",
      "import { computeVat } from './vat.js';",
      "assert.equal(typeof computeVat(200, false), 'number');",
      '',
    ].join('\n');
    writeFileSync(prodFile, prodContent);
    writeFileSync(testFile, vacuousTest);
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'add vat'], { cwd: repo });
    const commitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    const patch = execFileSync('git', ['show', '--format=', commitSha], { cwd: repo, encoding: 'utf8' });

    const worktreeRoot = mkdtempSync(join(tmpdir(), 'orq-wt-'));
    tempDirs.push(worktreeRoot);

    const vacuousOutcome = await runDifferentialMutationProbe({
      repoPath: repo,
      worktreeRoot,
      projectId: 'proj-1',
      checkedCommit: commitSha,
      patch,
      testArgv: [process.execPath, testFile],
      baselineDurationMs: 250,
    });

    // Live repo file was never modified
    expect(readFileSync(prodFile, 'utf8')).toBe(prodContent);
    expect(vacuousOutcome.probed).toBeGreaterThanOrEqual(2);
    expect(vacuousOutcome.killed).toBe(0);
    expect(vacuousOutcome.baseline).toMatchObject({ state: 'completed', exitCode: 0 });
    expect(vacuousOutcome.survivors).toHaveLength(vacuousOutcome.probed);

    // Now strengthen the test to falsify boundary & guard mutations
    writeFileSync(
      testFile,
      [
        "import assert from 'node:assert/strict';",
        "import { computeVat } from './vat.js';",
        'assert.equal(computeVat(500, true), 0);',
        'assert.equal(computeVat(500, false), 50);',
        'assert.equal(computeVat(501, false), 501 * 0.27);',
        '',
      ].join('\n'),
    );
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'strong test'], { cwd: repo });
    const strongSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

    const strongOutcome = await runDifferentialMutationProbe({
      repoPath: repo,
      worktreeRoot,
      projectId: 'proj-1',
      checkedCommit: strongSha,
      patch,
      testArgv: [process.execPath, join('src/billing/vat.test.js')],
      baselineDurationMs: 250,
    });
    expect(strongOutcome.killed).toBe(strongOutcome.probed);
    expect(strongOutcome.killed).toBeGreaterThan(0);
    expect(strongOutcome.observations.every(observation => observation.outcome === 'killed' && observation.control?.exitCode === 0)).toBe(true);
    expect(readFileSync(prodFile, 'utf8')).toBe(prodContent);
  });
});

describe('Moonshot #2: Causal Git Co-Evolution & Import Coupling Graph', () => {
  it('detects missing high-probability co-change partners and expands reuse discovery across non-keyword coupled files', async () => {
    const repo = makeTempGitRepo();
    mkdirSync(join(repo, 'db'), { recursive: true });
    mkdirSync(join(repo, 'src/ledger'), { recursive: true });
    mkdirSync(join(repo, 'src/codec'), { recursive: true });

    writeFileSync(join(repo, 'src/codec/wireFrame.ts'), 'export function encodeWire(v: number) { return String(v); }\n');
    writeFileSync(
      join(repo, 'src/ledger/journalEntry.ts'),
      "import { encodeWire } from '../codec/wireFrame.ts';\nexport function postJournal(n: number) { return encodeWire(n); }\n",
    );
    writeFileSync(join(repo, 'db/ledger_schema.sql'), 'CREATE TABLE journal (id INT);\n');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'c1'], { cwd: repo });

    // 4 co-evolutions between db/ledger_schema.sql and src/ledger/journalEntry.ts
    for (let i = 2; i <= 5; i++) {
      writeFileSync(join(repo, 'db/ledger_schema.sql'), `CREATE TABLE journal (id INT, v${i} INT);\n`);
      writeFileSync(
        join(repo, 'src/ledger/journalEntry.ts'),
        `import { encodeWire } from '../codec/wireFrame.ts';\nexport function postJournal(n: number) { return encodeWire(n + ${i}); }\n`,
      );
      execFileSync('git', ['add', '.'], { cwd: repo });
      execFileSync('git', ['commit', '-m', `co-change ${i}`], { cwd: repo });
    }

    const coChange = await computeTemporalCoChange(repo);
    const prob = coChange.probability('db/ledger_schema.sql', 'src/ledger/journalEntry.ts');
    expect(prob).toBeGreaterThanOrEqual(0.75);

    const coupling = await analyzeDiffCoupling(repo, ['db/ledger_schema.sql']);
    expect(coupling.missingPartners.map((p) => p.partnerFile)).toContain('src/ledger/journalEntry.ts');

    // Reuse discovery for "journal" pulls in 1-hop imported wireFrame.ts even though "wireFrame" shares 0 keywords with "journal"
    const reuseReport = await discoverReuse(repo, [
      'Adjust journal posting precision',
      'Update postJournal rounding',
    ]);
    const paths = reuseReport.candidates.map((c) => c.path);
    expect(paths).toContain('src/ledger/journalEntry.ts');
    expect(paths).toContain('src/codec/wireFrame.ts');
  });
});

describe('Moonshot #3 & #6: Bayesian Bandit Router, Correlated Condorcet Jury & Self-Calibrating Memory', () => {
  it('promotes failing tiers and economizes proven tiers in auto mode without overriding manual choices', () => {
    const db = openDatabase(':memory:');
    seedAgent(db, 'a1', 'claude-code');
    db.prepare("INSERT INTO projects (id, name, repo_path, default_branch, created_at, updated_at) VALUES ('p1', 'P1', '/tmp/p1', 'main', '2026-01-01', '2026-01-01')").run();
    db.prepare("INSERT INTO work_items (id, project_id, title, description, type, state, priority, run_policy, acceptance, created_at, updated_at) VALUES ('w1', 'p1', 'T', '', 'task', 'done', 'medium', '{\"weight\":\"normal\"}', '[]', '2026-01-01', '2026-01-01')").run();

    // Record 6 runs where 'balanced' on (implementation, normal) needed multiple revisions (only 1/6 clean first-pass)
    for (let i = 1; i <= 6; i++) {
      const runId = `r-${i}`;
      db.prepare("INSERT INTO runs (id, project_id, work_item_id, template, workflow_id, workflow_version, steps, phases, state, current_phase_index, budget, execution_count, created_at, updated_at) VALUES (?, 'p1', 'w1', 'standard', 'wf', 1, '[]', '[\"implementation\"]', 'completed', 0, 20, 2, '2026-01-01', '2026-01-01')").run(runId);
      const sel = JSON.stringify({ modelSelections: { a1: { tier: 'balanced', reason: 'development_task', source: 'auto', model: 'm', provider: 'claude-code', escalated: false } } });
      db.prepare("INSERT INTO phase_attempts (id, run_id, phase, attempt, state, lead_agent_id, reviewer_agent_ids, findings, selection, created_at, updated_at) VALUES (?, ?, 'implementation', 1, ?, 'a1', '[]', '[]', ?, '2026-01-01', '2026-01-01')")
        .run(`att-${i}-1`, runId, i === 1 ? 'approved' : 'revision_requested', sel);
      if (i > 1) {
        db.prepare("INSERT INTO phase_attempts (id, run_id, phase, attempt, state, lead_agent_id, reviewer_agent_ids, findings, selection, created_at, updated_at) VALUES (?, ?, 'implementation', 2, 'approved', 'a1', '[]', '[]', ?, '2026-01-01', '2026-01-01')")
          .run(`att-${i}-2`, runId, sel);
      }
    }

    const calibration = computeEmpiricalTierCalibration(db, 'p1');
    const promoted = selectTaskModel('auto', { phase: 'implementation', weight: 'normal' }, undefined, calibration);
    expect(promoted?.tier).toBe('strong');

    // Manual tier choice is NEVER overridden
    const manual = selectTaskModel('balanced', { phase: 'implementation', weight: 'normal' }, undefined, calibration);
    expect(manual?.tier).toBe('balanced');
    db.close();
  });

  it('penalizes pairwise miss-correlated reviewers in assignReviewerSeats to maximize independent error coverage', () => {
    const db = openDatabase(':memory:');
    seedAgent(db, 'lead-1', 'claude-code');
    seedAgent(db, 'rev-a', 'codex');
    seedAgent(db, 'rev-echo', 'antigravity');
    seedAgent(db, 'rev-ortho', 'antigravity');
    db.prepare("INSERT INTO projects (id, name, repo_path, default_branch, created_at, updated_at) VALUES ('p1', 'P1', '/tmp/p1', 'main', '2026-01-01', '2026-01-01')").run();
    db.prepare("INSERT INTO work_items (id, project_id, title, description, type, state, priority, run_policy, acceptance, created_at, updated_at) VALUES ('w1', 'p1', 'T', '', 'task', 'done', 'medium', '{\"weight\":\"heavy\"}', '[]', '2026-01-01', '2026-01-01')").run();
    db.prepare("INSERT INTO runs (id, project_id, work_item_id, template, workflow_id, workflow_version, steps, phases, state, current_phase_index, budget, execution_count, created_at, updated_at) VALUES ('r1', 'p1', 'w1', 'standard', 'wf', 1, '[]', '[\"implementation\"]', 'completed', 0, 20, 4, '2026-01-01', '2026-01-01')").run();

    // Across 5 defective artifacts (caught by rev-sentinel), rev-a and rev-echo both approved (joint miss!), while rev-ortho caught defects
    for (let i = 1; i <= 5; i++) {
      const attId = `att-${i}`;
      db.prepare("INSERT INTO phase_attempts (id, run_id, phase, attempt, state, lead_agent_id, reviewer_agent_ids, findings, selection, created_at, updated_at) VALUES (?, 'r1', 'implementation', ?, 'revision_requested', 'lead-1', '[\"rev-a\",\"rev-echo\",\"rev-ortho\"]', '[]', '{}', '2026-01-01', '2026-01-01')").run(attId, i);
      db.prepare("INSERT INTO reviews (id, attempt_id, reviewer_agent_id, provider, verdict, summary, findings, artifact_hash, created_at) VALUES (?, ?, 'rev-a', 'codex', 'approved', 'ok', '[]', ?, '2026-01-01')").run(`rv-a-${i}`, attId, `h-${i}`);
      db.prepare("INSERT INTO reviews (id, attempt_id, reviewer_agent_id, provider, verdict, summary, findings, artifact_hash, created_at) VALUES (?, ?, 'rev-echo', 'antigravity', 'approved', 'ok', '[]', ?, '2026-01-01')").run(`rv-e-${i}`, attId, `h-${i}`);
      const finding = JSON.stringify([{ severity: 'major', kind: 'fix', cause: 'code', location: 'src/x.ts:1', evidence: 'bug', fix: 'fix' }]);
      db.prepare("INSERT INTO reviews (id, attempt_id, reviewer_agent_id, provider, verdict, summary, findings, artifact_hash, created_at) VALUES (?, ?, 'rev-ortho', 'antigravity', 'changes_requested', 'bug', ?, ?, '2026-01-01')").run(`rv-o-${i}`, attId, finding, `h-${i}`);
    }

    const corr = reviewerMissCorrelations(db, 'p1', 'change');
    expect(corr.get('rev-a')?.get('rev-echo') ?? 0).toBeGreaterThan(corr.get('rev-a')?.get('rev-ortho') ?? 0);

    const assigned = assignReviewerSeats(
      { count: 2, fill: true, modes: ['verify', 'challenge'] },
      'claude-code',
      [],
      [{ agent: { id: 'rev-a', name: 'Alpha' }, provider: 'codex', primaryUsable: true, roleScore: 3, softLimited: false, precision: 0.7 }],
      [
        { agent: { id: 'rev-echo', name: 'Echo' }, provider: 'antigravity', primaryUsable: true, roleScore: 3, softLimited: false, precision: 0.7 },
        { agent: { id: 'rev-ortho', name: 'Ortho' }, provider: 'antigravity', primaryUsable: true, roleScore: 3, softLimited: false, precision: 0.7 },
      ],
      corr,
    );
    expect(assigned.agents.map((a) => a.id)).toEqual(['rev-a', 'rev-ortho']);
    db.close();
  });

  it('automatically quarantines both auto-distilled and human-approved rules/skills with negative counterfactual uplift without deleting data', () => {
    const db = openDatabase(':memory:');
    const events = new EventStore(db);
    const knowledge = new KnowledgeStore(db, events);
    const skillsDir = scratchDir();
    tempDirs.push(skillsDir);
    const projects = new ProjectRegistry(db, events, {
      home: skillsDir,
      dbPath: join(skillsDir, 'orqestria.db'),
      tokenPath: join(skillsDir, 'token'),
      worktreeRoot: join(skillsDir, 'worktrees'),
      host: '127.0.0.1',
      port: 0,
      supervisionIntervalMs: 0,
      forbiddenRoots: [],
    });
    const skills = new SkillRegistry({ db, events, projects, homeDir: skillsDir, builtinDir: null });
    seedAgent(db, 'a1', 'claude-code');

    db.prepare("INSERT INTO projects (id, name, repo_path, default_branch, created_at, updated_at) VALUES ('p1', 'P1', '/tmp/p1', 'main', '2026-01-01', '2026-01-01')").run();
    db.prepare("INSERT INTO work_items (id, project_id, title, description, type, state, priority, run_policy, acceptance, created_at, updated_at) VALUES ('w1', 'p1', 'Auth token check', '', 'task', 'done', 'medium', '{\"weight\":\"normal\"}', '[]', '2026-01-01', '2026-01-01')").run();

    // Add a human-approved repo lesson rule and a mandatory human-authored project skill
    const upserted = upsertPersonRepoRule(
      emptyRepoLessons(),
      {
        modulePath: 'src/auth',
        rule: 'Always wrap auth checks in legacy global lock before validation',
        files: ['src/auth/token.ts'],
      },
      '2026-01-01T00:00:00Z',
    );
    writeRepoLessons(knowledge, {
      projectId: 'p1',
      record: upserted.record,
      actor: 'person',
    });
    const createdSkill = skills.create(
      {
        name: 'harmful-legacy-lock',
        description: 'Legacy auth locking playbook',
        body: 'Use legacy global lock on every auth request.',
        projectId: 'p1',
      },
      'person',
    );
    skills.assign({ skillId: createdSkill.id, projectId: 'p1', mode: 'mandatory' }, 'person');

    const beforeBlock = repoLessonsBlock(knowledge, 'p1', { moduleHints: ['src/auth/token.ts'] });
    expect(beforeBlock).toContain('legacy global lock');
    expect(skills.select({ projectId: 'p1', agentId: 'a1', phase: 'implementation' }).selected.map((s) => s.skillId)).toContain(createdSkill.id);

    // Simulate 8 runs WITH rule R1 + skill injected where 7/8 needed revisions (clean rate = 12.5%),
    // and 6 baseline runs WITHOUT them where 5/6 passed cleanly on first attempt (clean rate = 83.3%).
    for (let i = 1; i <= 8; i++) {
      const runId = `r-in-${i}`;
      const attId = `in-${i}`;
      db.prepare("INSERT INTO runs (id, project_id, work_item_id, template, workflow_id, workflow_version, steps, phases, state, current_phase_index, budget, execution_count, created_at, updated_at) VALUES (?, 'p1', 'w1', 'standard', 'wf', 1, '[]', '[\"implementation\"]', 'completed', 0, 40, 2, '2026-01-01', '2026-01-01')").run(runId);
      db.prepare("INSERT INTO phase_attempts (id, run_id, phase, attempt, state, lead_agent_id, reviewer_agent_ids, findings, selection, created_at, updated_at) VALUES (?, ?, 'implementation', 1, ?, 'a1', '[]', '[]', '{}', '2026-01-01', '2026-01-01')")
        .run(attId, runId, i === 1 ? 'approved' : 'revision_requested');
      recordAttemptMemoryInjection(db, attId, { repoRuleIds: [upserted.ruleId], skillHashes: [createdSkill.contentHash], weight: 'normal' });
    }
    for (let i = 1; i <= 6; i++) {
      const runId = `r-out-${i}`;
      const attId = `out-${i}`;
      db.prepare("INSERT INTO runs (id, project_id, work_item_id, template, workflow_id, workflow_version, steps, phases, state, current_phase_index, budget, execution_count, created_at, updated_at) VALUES (?, 'p1', 'w1', 'standard', 'wf', 1, '[]', '[\"implementation\"]', 'completed', 0, 40, 1, '2026-01-01', '2026-01-01')").run(runId);
      db.prepare("INSERT INTO phase_attempts (id, run_id, phase, attempt, state, lead_agent_id, reviewer_agent_ids, findings, selection, created_at, updated_at) VALUES (?, ?, 'implementation', 1, ?, 'a1', '[]', '[]', '{}', '2026-01-01', '2026-01-01')")
        .run(attId, runId, i <= 5 ? 'approved' : 'revision_requested');
      recordAttemptMemoryInjection(db, attId, { repoRuleIds: [], skillHashes: [], weight: 'normal' });
    }

    const report = evaluateAndQuarantineMemory(db, knowledge, events, 'p1');
    expect(report.quarantinedRuleIds).toContain(upserted.ruleId);
    expect(report.quarantinedSkillHashes).toContain(createdSkill.contentHash);
    expect(isMemoryQuarantined(knowledge, 'p1', { ruleId: upserted.ruleId })).toBe(true);

    // Muted from prompt injection, while underlying knowledge document & skill remain intact (reversible!)
    const afterBlock = repoLessonsBlock(knowledge, 'p1', { moduleHints: ['src/auth/token.ts'] });
    expect(afterBlock).toBe('');
    expect(skills.get(createdSkill.id).name).toBe('harmful-legacy-lock');
    const selected = skills.select({ projectId: 'p1', agentId: 'a1', phase: 'implementation' });
    expect(selected.selected.map((s) => s.skillId)).not.toContain(createdSkill.id);
    db.close();
  });

  it('maintains drift-free bi-temporal state facts across superseding project episodes', () => {
    const episodes: LeadEpisode[] = [
      { seq: 2, prevSeq: null, at: '2026-01-01T00:00:00Z', kind: 'run_blocked', workItemId: 'wi-42', title: 'Payment webhook', summary: 'run.blocked [review_rounds]: signature failed', refs: { runId: 'r1' } },
      { seq: 5, prevSeq: 2, at: '2026-01-01T01:00:00Z', kind: 'decision_recorded', workItemId: 'wi-42', title: 'Decision: webhook-hmac', summary: 'Use raw-body SHA256 (avoids JSON re-serialization)', refs: { decisionId: 'd1' } },
      { seq: 9, prevSeq: 5, at: '2026-01-01T02:00:00Z', kind: 'task_integrated', workItemId: 'wi-42', title: 'Payment webhook', summary: 'Integrated into main (abc1234).', refs: { commitSha: 'abc1234' } },
    ];

    const ledger = deriveBiTemporalFacts(episodes);
    // The earlier run_blocked fact on wi-42 is invalidated at seq 9 when wi-42 integrates!
    expect(ledger.active.some((f) => f.subjectId === 'wi-42' && f.category === 'work_item_status' && f.validFromSeq === 9)).toBe(true);
    expect(ledger.superseded.some((f) => f.subjectId === 'wi-42' && f.validFromSeq === 2 && f.invalidatedBySeq === 9)).toBe(true);

    const db = openDatabase(':memory:');
    db.prepare("INSERT INTO projects (id, name, repo_path, default_branch, created_at, updated_at) VALUES ('p1', 'P1', '/tmp/p1', 'main', '2026-01-01', '2026-01-01')").run();
    const events = new EventStore(db);
    events.append({ projectId: 'p1', type: 'run.blocked', payload: { workItemId: 'wi-42', runId: 'r1', reason: 'stuck' }, actor: 'orchestrator' });
    events.append({ projectId: 'p1', type: 'integration.completed', payload: { workItemId: 'wi-42', mergeSha: 'deadbeef1234', targetBranch: 'main' }, actor: 'orchestrator' });

    const spine = leadMemorySnapshot(db, 'p1');
    expect(spine.biTemporalFacts.active.some((f) => f.subjectId === 'wi-42' && f.assertion.includes('deadbeef1234'))).toBe(true);
    expect(spine.biTemporalFacts.superseded.some((f) => f.subjectId === 'wi-42' && f.invalidatedBySeq !== null)).toBe(true);
    db.close();
  });
});

describe('Moonshot #4: Speculative Parallel Worktree Tournament', () => {
  it('keeps running a single lead by default and picks Pareto-dominant candidate', () => {
    // Attempt 1 (not escalated) -> never wastes quota
    expect(
      shouldRunSpeculativeTournament({
        phaseKind: 'change',
        phaseId: 'implementation',
        allocationMode: 'auto',
        remainingBudget: 6,
        primaryProviderHealthy: true,
      }),
    ).toBe(false);

    const anchoredPrimary: TournamentCandidateMetrics = {
      ok: true,
      hasChanges: true,
      conflictMarkers: 0,
      diffGateFindings: 0,
      testsPassed: true,
      mutationKillRate: 0.33,
      riskElevated: true,
      changedLines: 145,
    };
    const cleanChallenger: TournamentCandidateMetrics = {
      ok: true,
      hasChanges: true,
      conflictMarkers: 0,
      diffGateFindings: 0,
      testsPassed: true,
      mutationKillRate: 1.0,
      riskElevated: false,
      changedLines: 28,
    };

    expect(compareTournamentCandidates(cleanChallenger, anchoredPrimary)).toBeLessThan(0);
  });
});

describe('Moonshot #5: Footprint Commutativity Scheduling & Live merge-tree Radar', () => {
  it('predicts coupled file footprints for ready-queue commutativity and detects live hunk collisions via git merge-tree --write-tree', async () => {
    const repo = makeTempGitRepo();
    mkdirSync(join(repo, 'src/shared'), { recursive: true });
    mkdirSync(join(repo, 'src/reports'), { recursive: true });
    writeFileSync(join(repo, 'src/shared/currency.ts'), 'export const BASE = "EUR";\nexport function round(n: number) { return Math.round(n * 100) / 100; }\n');
    writeFileSync(join(repo, 'src/reports/exportCsv.ts'), 'export function csv() { return "a,b"; }\n');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });

    const candidateFootprint = await predictWorkItemFootprint(repo, {
      title: 'Add JPY rounding in src/shared/currency.ts',
      description: 'Update currency helper',
      acceptance: ['src/shared/currency.ts handles zero-decimal currencies'],
    });
    expect(candidateFootprint).toContain('src/shared/currency.ts');

    const collision = findCommutativityCollision(candidateFootprint, [
      { workItemId: 'wi-active-1', files: new Set(['src/shared/currency.ts', 'src/checkout/cart.ts']) },
    ]);
    expect(collision).toEqual({ collidingWorkItemId: 'wi-active-1', sharedFiles: ['src/shared/currency.ts'] });

    // Disjoint task has no collision
    const disjoint = findCommutativityCollision(['src/reports/exportCsv.ts'], [
      { workItemId: 'wi-active-1', files: new Set(['src/shared/currency.ts']) },
    ]);
    expect(disjoint).toBeNull();

    // Create two branches in git: one colliding on src/shared/currency.ts, one orthogonal on src/reports/exportCsv.ts
    execFileSync('git', ['checkout', '-b', 'feat/branch-a'], { cwd: repo });
    writeFileSync(join(repo, 'src/shared/currency.ts'), 'export const BASE = "USD";\nexport function round(n: number) { return Math.floor(n); }\n');
    execFileSync('git', ['commit', '-am', 'branch a change'], { cwd: repo });

    execFileSync('git', ['checkout', 'main'], { cwd: repo });
    execFileSync('git', ['checkout', '-b', 'feat/branch-b-collide'], { cwd: repo });
    writeFileSync(join(repo, 'src/shared/currency.ts'), 'export const BASE = "GBP";\nexport function round(n: number) { return Number(n.toFixed(4)); }\n');
    execFileSync('git', ['commit', '-am', 'branch b colliding change'], { cwd: repo });

    execFileSync('git', ['checkout', 'main'], { cwd: repo });
    execFileSync('git', ['checkout', '-b', 'feat/branch-c-clean'], { cwd: repo });
    writeFileSync(join(repo, 'src/reports/exportCsv.ts'), 'export function csv() { return "x,y,z"; }\n');
    execFileSync('git', ['commit', '-am', 'branch c orthogonal change'], { cwd: repo });

    const radar = await probeLiveSiblingMergeTree(repo, repo, 'feat/branch-a', [
      { workItemId: 'wi-b', branch: 'feat/branch-b-collide' },
      { workItemId: 'wi-c', branch: 'feat/branch-c-clean' },
    ]);
    expect(radar).toEqual([
      {
        siblingWorkItemId: 'wi-b',
        siblingBranch: 'feat/branch-b-collide',
        conflictingFiles: ['src/shared/currency.ts'],
      },
    ]);
  });
});

describe('Runtime Integration: WorktreeManager Checkpoint Radar & Epistemic Reviewer Signals', () => {
  it('emits worktree.commutativity_conflict during WorktreeManager.checkpoint when two active tasks collide on a tax compliance module', async () => {
    const dir = scratchDir();
    tempDirs.push(dir);
    const repo = await makeRepo(dir);
    mkdirSync(join(repo, 'src/tax'), { recursive: true });
    writeFileSync(join(repo, 'src/tax/vatRate.ts'), 'export function vatRate(country: string): number {\n  return country === "DE" ? 0.19 : 0.20;\n}\n');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@localhost', 'commit', '-m', 'seed tax module'], { cwd: repo });

    const rt = makeRuntime(dir);
    try {
      const project = await rt.projects.register({ name: 'TaxEngine', repoPath: repo }, 'person');
      const taskA = rt.workItems.create({ projectId: project.id, title: 'Add HU VAT statutory rate', description: '', type: 'task' }, 'person');
      const taskB = rt.workItems.create({ projectId: project.id, title: 'Add AT VAT reduced tier', description: '', type: 'task' }, 'person');

      const wtA = await rt.worktrees.create(taskA.id, { actor: 'orchestrator' });
      const wtB = await rt.worktrees.create(taskB.id, { actor: 'orchestrator' });

      writeFileSync(join(wtA.path, 'src/tax/vatRate.ts'), 'export function vatRate(country: string): number {\n  if (country === "HU") return 0.27;\n  return 0.19;\n}\n');
      const firstCheckpoint = await rt.worktrees.checkpoint(wtA.id, { actor: 'orchestrator', message: 'task A vat' });
      expect(firstCheckpoint?.siblingConflicts).toBeUndefined();

      writeFileSync(join(wtB.path, 'src/tax/vatRate.ts'), 'export function vatRate(country: string): number {\n  if (country === "AT") return 0.10;\n  return 0.20;\n}\n');
      const secondCheckpoint = await rt.worktrees.checkpoint(wtB.id, { actor: 'orchestrator', message: 'task B vat' });

      expect(secondCheckpoint?.siblingConflicts).toEqual([
        {
          siblingWorkItemId: taskA.id,
          siblingBranch: wtA.branch,
          conflictingFiles: ['src/tax/vatRate.ts'],
        },
      ]);

      const conflictEvents = rt.events.readAfter({ projectId: project.id }).filter((e) => e.type === 'worktree.commutativity_conflict');
      expect(conflictEvents).toHaveLength(1);
      expect(conflictEvents[0]!.payload.workItemId).toBe(taskB.id);
    } finally {
      await rt.close();
    }
  });

  it('surfaces pre-review epistemic mutation notes and structural coupling signals inside buildReviewerPrompt', async () => {
    const dir = scratchDir();
    tempDirs.push(dir);
    const repo = await makeRepo(dir);
    const rt = makeRuntime(dir);
    try {
      const project = await rt.projects.register({ name: 'ComplianceService', repoPath: repo }, 'person');
      const agent = rt.agents.create({ name: 'Auditor', role: 'Legal & Privacy Reviewer', provider: 'claude-code' }, 'person');
      const item = rt.workItems.create({
        projectId: project.id,
        title: 'Enforce GDPR retention cutoff in archival worker',
        description: 'Purge records older than statutory window.',
        type: 'task',
        acceptance: ['Records past statutory retention days are purged'],
      }, 'person');

      const prompt = buildReviewerPrompt({
        agent,
        item,
        phase: { ...PHASES.implementation, step: { type: 'implementation' } },
        artifact: {
          kind: 'change',
          content: 'diff --git a/src/compliance/retention.ts b/src/compliance/retention.ts\n+if (days >= 365) purge();\n',
          hash: 'abc123',
        },
        mode: 'challenge',
        testCheck: {
          command: 'npm test',
          result: 'passed',
          scope: 'focused',
          fallback: false,
          report: 'exit 0 in 310 ms',
          epistemicNotes: 'Differential micro-mutation probe: 1/2 survived (`src/compliance/retention.ts:14` `>=` -> `>`).',
        },
        epistemicSignals: [
          'Historical co-change missing partner: `src/compliance/auditTrail.ts` co-changed in 88% of commits touching `src/compliance/retention.ts`.',
          'Live sibling conflict warning: `cai/other-branch` modifies `src/compliance/retention.ts`.',
        ].join('\n'),
      });

      expect(prompt).toContain('Differential micro-mutation probe: 1/2 survived');
      expect(prompt).toContain('STRUCTURAL & EPISTEMIC SIGNALS');
      expect(prompt).toContain('src/compliance/auditTrail.ts');
      expect(prompt).toContain('cai/other-branch');
    } finally {
      await rt.close();
    }
  });
});
