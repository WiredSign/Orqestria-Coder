import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBackend, type ExecutionRequest } from '../src/execution/backend.ts';
import { git } from '../src/git.ts';
import { parseScreens, type Capturer } from '../src/preview.ts';
import type { Runtime } from '../src/runtime.ts';
import { TryoutService } from '../src/tryout.ts';
import { condenseFastLanePhases } from '../src/workflow/fastLane.ts';
import { groundChallengeReviewFindings } from '../src/workflow/challengeGrounding.ts';
import {
  buildBlindArenaJudgePrompt,
  parseBlindArenaJudgeVerdict,
  shouldRunSpeculativeTournament,
} from '../src/workflow/speculativeTournament.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];

afterEach(async () => {
  for (const rt of runtimes.splice(0)) {
    await rt.chat.idle();
    await rt.orchestrator.waitForIdle();
    rt.close();
  }
  if (dir) cleanup(dir);
  dir = undefined;
});

async function settle(rt: Runtime): Promise<void> {
  await rt.orchestrator.waitForIdle();
  await new Promise((resolve) => setImmediate(resolve));
  await rt.orchestrator.waitForIdle();
  await new Promise((resolve) => setImmediate(resolve));
}

describe('Phase 5A — Auto Fast-Lane Phase Condensation', () => {
  it('condenses uncustomized light task and bug workflows to direct execution + test while preserving human gates, custom workflows, and security/normal items', async () => {
    // Pure structural gate checks across task, bug, security, and human-gated items
    expect(
      condenseFastLanePhases({
        phases: ['specification', 'design', 'implementation_plan', 'implementation', 'testing', 'documentation'],
        workflowKey: 'task',
        workflowVersion: 1,
        itemType: 'task',
        weight: 'light',
        hasAcceptance: true,
        approvalPhases: [],
        source: 'user',
        explicitTemplateOverride: false,
      }),
    ).toEqual({
      activated: true,
      phases: ['implementation', 'testing'],
    });

    expect(
      condenseFastLanePhases({
        phases: ['diagnosis', 'fix_plan', 'fix', 'regression', 'documentation'],
        workflowKey: 'bug',
        workflowVersion: 1,
        itemType: 'bug',
        weight: 'light',
        hasAcceptance: true,
        approvalPhases: [],
        source: 'sentry',
        explicitTemplateOverride: false,
      }),
    ).toEqual({
      activated: true,
      phases: ['fix', 'regression'],
    });

    // Human-configured approval gate on 'specification' must NEVER be bypassed
    expect(
      condenseFastLanePhases({
        phases: ['specification', 'design', 'implementation_plan', 'implementation', 'testing', 'documentation'],
        workflowKey: 'task',
        workflowVersion: 1,
        itemType: 'task',
        weight: 'light',
        hasAcceptance: true,
        approvalPhases: ['specification'],
        source: 'user',
        explicitTemplateOverride: false,
      }).activated,
    ).toBe(false);

    // Security-sourced item or normal weight must NEVER condense
    expect(
      condenseFastLanePhases({
        phases: ['specification', 'design', 'implementation_plan', 'implementation', 'testing', 'documentation'],
        workflowKey: 'task',
        workflowVersion: 1,
        itemType: 'task',
        weight: 'light',
        hasAcceptance: true,
        approvalPhases: [],
        source: 'security',
        explicitTemplateOverride: false,
      }).activated,
    ).toBe(false);

    // End-to-end Orchestrator run: a light task skips 4 prose steps and finishes directly via implementation + testing
    dir = scratchDir();
    const repoPath = await makeRepo(dir);
    writeFileSync(
      join(repoPath, 'package.json'),
      JSON.stringify({ name: 'fastlane-demo', version: '1.0.0', scripts: { test: 'node -e "process.exit(0)"' } }, null, 2),
    );
    await git(repoPath, ['add', 'package.json']);
    await git(repoPath, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'add test script']);

    const executedPhases: string[] = [];
    const backend = new ScriptedBackend({
      script: (req: ExecutionRequest) => {
        if (req.role === 'lead' && !req.prompt.includes('orqestria-reuse') && !req.prompt.includes('orqestria-classification')) {
          executedPhases.push(req.phase);
          writeFileSync(join(req.cwd, 'cli-flag.ts'), 'export const verboseFlag = true;\n');
          return { answer: 'Added verbose CLI flag.' };
        }
        return { answer: JSON.stringify({ verdict: 'approved', summary: 'Looks good.', findings: [] }) };
      },
    });
    const rt = makeRuntime(dir, {}, { backend });
    runtimes.push(rt);
    const project = await rt.projects.register({ repoPath, name: 'FastLaneRepo' }, 'test');
    rt.agents.create({ name: 'Dev', role: 'Software developer', provider: 'claude-code', roleKinds: ['developer'] }, 'test');
    rt.agents.create({ name: 'Rev', role: 'Code reviewer', provider: 'codex', roleKinds: ['reviewer'] }, 'test');

    const item = rt.workItems.create(
      {
        projectId: project.id,
        type: 'task',
        title: 'Add --verbose CLI flag default export',
        description: 'Export verboseFlag boolean from cli-flag.ts.',
        acceptance: ['cli-flag.ts exports verboseFlag = true'],
        acceptanceChecks: [[{ kind: 'test' }]],
        runPolicy: { weight: 'light', weightReason: 'Single constant export' },
      },
      'user',
    );

    const run = await rt.orchestrator.start(item.id, 'user');
    expect(run.phases).toEqual(['implementation', 'testing']);
    await settle(rt);
    expect(rt.orchestrator.latestRun(item.id)?.state).toBe('completed');
    expect(executedPhases).toEqual(['implementation']);
    const events = rt.events.readAfter({ projectId: project.id });
    expect(events.some((e) => e.type === 'run.fast_lane_activated')).toBe(true);
  });
});

describe('Phase 5B — Execution-Grounded Challenge Review & Interactive Browser Preview Assertions', () => {
  it('downgrades unverified theoretical challenge blockers when pre-review tests pass, keeps reproduced probe failures blocking without dirtying live worktree, and sends back failed DOM assertions in preview', async () => {
    dir = scratchDir();
    const repoPath = await makeRepo(dir);
    mkdirSync(join(repoPath, 'src'), { recursive: true });
    writeFileSync(
      join(repoPath, 'src', 'tax.mjs'),
      'export function computeVat(netCents) {\n  if (netCents < 0) return 0;\n  return Math.round(netCents * 0.27);\n}\n',
    );
    await git(repoPath, ['add', '.']);
    await git(repoPath, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'add tax module']);
    const headSha = (await git(repoPath, ['rev-parse', 'HEAD'])).stdout.trim();

    // 1. Theoretical objection whose reproduction probe PASSES (exit 0 -> does NOT falsify the code!)
    const unverifiedOutcome = await groundChallengeReviewFindings({
      repoPath,
      worktreeRoot: join(dir, 'worktrees'),
      projectId: 'proj-tax',
      checkedCommit: headSha,
      preReviewTestsPassed: true,
      review: {
        verdict: 'changes_requested',
        summary: 'Theoretical concern about rounding.',
        details: 'Checked computeVat.',
        findings: [
          {
            severity: 'major',
            kind: 'fix',
            cause: 'code',
            location: 'src/tax.mjs:3',
            evidence: 'I suspect computeVat(100) might return NaN.',
            fix: 'Rewrite Math.round.',
            reproductionCommand: [
              process.execPath,
              '-e',
              'import("./src/tax.mjs").then(m => { if (Number.isNaN(m.computeVat(100))) process.exit(1); })',
            ],
          },
        ],
        missingSkills: [],
      },
      signal: new AbortController().signal,
    });

    expect(unverifiedOutcome.verdict).toBe('approved');
    expect(unverifiedOutcome.findings[0]?.severity).toBe('minor');
    expect(unverifiedOutcome.findings[0]?.unverifiedChallenge).toBe(true);

    // 2. Genuine edge-case bug where the challenge probe FAILS (exits non-zero in isolated worktree!)
    const reproducedOutcome = await groundChallengeReviewFindings({
      repoPath,
      worktreeRoot: join(dir, 'worktrees'),
      projectId: 'proj-tax',
      checkedCommit: headSha,
      preReviewTestsPassed: true,
      review: {
        verdict: 'changes_requested',
        summary: 'NaN input bypasses negative guard.',
        details: 'Ran isolated node probe.',
        findings: [
          {
            severity: 'major',
            kind: 'fix',
            cause: 'code',
            location: 'src/tax.mjs:2',
            evidence: 'computeVat(NaN) returns NaN instead of 0 because NaN < 0 is false.',
            fix: 'Guard with !Number.isFinite(netCents) || netCents < 0.',
            reproductionCommand: [
              process.execPath,
              '-e',
              'import { writeFileSync } from "node:fs"; import("./src/tax.mjs").then(m => { writeFileSync("probe-temp.txt", "dirty"); if (Number.isNaN(m.computeVat(NaN))) { console.error("REPRODUCED: computeVat(NaN) === NaN"); process.exit(1); } })',
            ],
          },
        ],
        missingSkills: [],
      },
      signal: new AbortController().signal,
    });

    expect(reproducedOutcome.verdict).toBe('changes_requested');
    expect(reproducedOutcome.findings[0]?.severity).toBe('major');
    expect(reproducedOutcome.findings[0]?.verifiedReproduction?.exitCode).toBe(1);
    expect(reproducedOutcome.findings[0]?.evidence).toContain('REPRODUCED: computeVat(NaN) === NaN');
    // Live repoPath must stay completely untouched by probe-temp.txt!
    expect(() => readFileSync(join(repoPath, 'probe-temp.txt'), 'utf8')).toThrow();

    // 3. Interactive Preview DOM Assertions in parseScreens + TryoutService
    const parsedScreens = parseScreens(
      'Done.\n```orqestria-screens\n[{"path":"/checkout","title":"Checkout total","click":["#apply-coupon"],"waitFor":"#summary","expectSelector":"#discount-badge","expectText":"20% OFF"}]\n```',
    );
    expect(parsedScreens).toEqual([
      {
        path: '/checkout',
        title: 'Checkout total',
        click: ['#apply-coupon'],
        waitFor: '#summary',
        expectSelector: '#discount-badge',
        expectText: '20% OFF',
      },
    ]);

    const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
    const mockCapture: Capturer = async (input) =>
      input.screens.map((screen) => ({
        screen,
        viewport: 'desktop',
        url: `http://127.0.0.1:4100${screen.path}`,
        png: PNG,
        status: 200,
        error: screen.path === '/checkout' ? 'expected selector #discount-badge was not visible' : null,
        consoleErrors: [],
        pageErrors: [],
        ...(screen.path === '/checkout'
          ? { assertionErrors: ['expected selector #discount-badge was not visible'] }
          : {}),
      }));

    const tryout = new TryoutService({
      previews: {
        enabled: () => true,
        capture: mockCapture,
        run: async (input) => ({
          url: 'http://127.0.0.1:4100',
          shots: await mockCapture({
            baseUrl: 'http://127.0.0.1:4100',
            screens: input.screens,
            viewports: ['desktop'],
            signal: input.signal,
          }),
          error: null,
          log: '',
          durationMs: 50,
        }),
      },
    });

    const tryoutRes = await tryout.run({
      project: {
        id: 'proj-ui',
        name: 'UI Shop',
        repoPath,
        defaultBranch: 'main',
        status: 'active',
        priority: 0,
        settings: { preview: { command: ['node', 'server.js'], paths: ['/'] } },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      workItemId: 'wi-ui',
      cwd: repoPath,
      screens: parsedScreens!,
      named: true,
      signal: new AbortController().signal,
    });

    expect(tryoutRes.verdict.kind).toBe('sent_back');
    if (tryoutRes.verdict.kind === 'sent_back') {
      expect(tryoutRes.verdict.cause).toBe('screen');
      expect(tryoutRes.verdict.evidence).toContain('expected selector #discount-badge was not visible');
    }
  });
});

describe('Phase 5C — Best-of-2 Cross-Provider Arena (Parallel Worktrees + Deterministic Tests + Blind Judge)', () => {
  it('runs 2 orthogonal providers in parallel worktrees in arena mode, picks the deterministic test-passing winner, and supports anonymized blind judging on ties', async () => {
    // Gate rules: Attempt 1 ordinary item -> false; only explicit Arena -> true
    expect(
      shouldRunSpeculativeTournament({
        phaseKind: 'change',
        phaseId: 'implementation',
        allocationMode: 'auto',
        remainingBudget: 6,
        primaryProviderHealthy: true,
      }),
    ).toBe(false);

    expect(
      shouldRunSpeculativeTournament({
        phaseKind: 'change',
        phaseId: 'implementation',
        allocationMode: 'auto',
        arenaMode: true,
        remainingBudget: 4,
        primaryProviderHealthy: true,
      }),
    ).toBe(true);

    expect(
      shouldRunSpeculativeTournament({
        phaseKind: 'change',
        phaseId: 'implementation',
        allocationMode: 'auto',
        arenaMode: true,
        remainingBudget: 1,
        primaryProviderHealthy: true,
      }),
    ).toBe(false);

    // Blind Judge prompt anonymization + verdict parsing
    const judgePrompt = buildBlindArenaJudgePrompt({
      title: 'Implement rate limiter sliding window',
      acceptance: ['Rejects requests above quota within window'],
      patchA: '+export const limit = 10;\n',
      patchB: '+export function allowRequest(now, hits) { return hits.length < 10; }\n',
    });
    expect(judgePrompt).toContain('CANDIDATE A');
    expect(judgePrompt).toContain('CANDIDATE B');
    expect(judgePrompt).not.toMatch(/claude|codex|antigravity/i);
    expect(parseBlindArenaJudgeVerdict('{"winner":"B","reason":"Implements complete function"}')).toBe('B');

    // End-to-end Orchestrator Arena race: Primary (claude-code) breaks tests, Challenger (codex) passes tests!
    dir = scratchDir();
    const repoPath = await makeRepo(dir);
    writeFileSync(
      join(repoPath, 'package.json'),
      JSON.stringify(
        {
          name: 'arena-demo',
          version: '1.0.0',
          type: 'module',
          scripts: {
            test: 'node -e "import(\'./calc.mjs\').then(m => process.exit(m.sum(2, 3) === 5 ? 0 : 1)).catch(() => process.exit(1))"',
          },
        },
        null,
        2,
      ),
    );
    writeFileSync(join(repoPath, 'calc.mjs'), 'export function sum(a, b) { return 0; }\n');
    await git(repoPath, ['add', '.']);
    await git(repoPath, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'seed calc']);

    const leadProvidersDispatched: string[] = [];
    const backend = new ScriptedBackend({
      script: (req: ExecutionRequest) => {
        if (req.role === 'lead' && req.phase === 'implementation' && req.mode === 'workspace_write') {
          leadProvidersDispatched.push(req.agent.provider);
          if (req.agent.provider === 'claude-code') {
            // Primary writes buggy implementation (2 * 3 = 6 !== 5 -> fails `npm run test`!)
            writeFileSync(join(req.cwd, 'calc.mjs'), 'export function sum(a, b) { return a * b; }\n');
            return { answer: 'Implemented sum via multiplication.' };
          }
          // Challenger (codex) writes correct implementation (2 + 3 = 5 -> passes `npm run test`!)
          writeFileSync(join(req.cwd, 'calc.mjs'), 'export function sum(a, b) { return a + b; }\n');
          return { answer: 'Implemented sum via addition.' };
        }
        return { answer: JSON.stringify({ verdict: 'approved', summary: 'Verified.', findings: [], verified: [1] }) };
      },
    });

    const rt = makeRuntime(dir, {}, { backend });
    runtimes.push(rt);
    const project = await rt.projects.register({ repoPath, name: 'ArenaProject' }, 'test');
    rt.agents.create({ name: 'ClaudeLead', role: 'Lead developer', provider: 'claude-code', roleKinds: ['developer'] }, 'test');
    rt.agents.create({ name: 'CodexLead', role: 'Senior engineer', provider: 'codex', roleKinds: ['developer', 'engineer'] }, 'test');
    rt.agents.create({ name: 'ClaudeRev', role: 'Code reviewer', provider: 'claude-code', roleKinds: ['reviewer'] }, 'test');
    rt.agents.create({ name: 'AntigravityRev', role: 'Challenge reviewer', provider: 'antigravity', roleKinds: ['reviewer'] }, 'test');

    const small = rt.workflows.get('small');
    const item = rt.workItems.create(
      {
        projectId: project.id,
        type: 'subtask',
        template: small.key,
        title: 'Implement sum(a, b) in calc.mjs',
        description: 'Return the arithmetic sum of a and b.',
        acceptance: ['sum(2, 3) returns 5'],
        acceptanceChecks: [[{ kind: 'test' }]],
        runPolicy: { weight: 'heavy', weightReason: 'Core arithmetic engine', arena: true },
      },
      'user',
    );

    await rt.orchestrator.start(item.id, 'user');
    await settle(rt);

    const finalRun = rt.orchestrator.latestRun(item.id)!;
    expect(finalRun.state).toBe('completed');
    expect(new Set(leadProvidersDispatched)).toEqual(new Set(['claude-code', 'codex']));
    const events = rt.events.readAfter({ projectId: project.id });
    const arenaEvent = events.find((e) => e.type === 'run.speculative_tournament_completed');
    expect(arenaEvent).toBeDefined();
    expect(arenaEvent?.payload).toMatchObject({ winner: 'challenger' });
  });
  it('starts a later round\'s challenger from the work already committed, so adopting it keeps earlier rounds', async () => {
    dir = scratchDir();
    const repoPath = await makeRepo(dir);
    // The test fails the primary's multiplication, so the challenger wins each round and is adopted.
    writeFileSync(join(repoPath, 'package.json'), JSON.stringify({ name: 'arena-rounds', version: '1.0.0', type: 'module',
      scripts: { test: 'node -e "import(\'./calc.mjs\').then(m => process.exit(m.sum(2, 3) === 5 ? 0 : 1)).catch(() => process.exit(1))"' } }));
    writeFileSync(join(repoPath, 'calc.mjs'), 'export function sum(a, b) { return 0; }\n');
    await git(repoPath, ['add', '.']);
    await git(repoPath, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'seed calc']);

    let round = 0;
    let challengerRound = 0;
    const challengerSawFirstRound: boolean[] = [];
    let reviewed = false;
    const backend = new ScriptedBackend({
      script: (req: ExecutionRequest) => {
        if (req.role === 'lead' && req.phase === 'implementation' && req.mode === 'workspace_write') {
          const challenger = /[\\/]_speculative-[^\\/]*$/.test(req.cwd);
          if (!challenger) {
            round += 1;
            writeFileSync(join(req.cwd, 'calc.mjs'), 'export function sum(a, b) { return a * b; }\n');
            return { answer: 'Primary attempt.' };
          }
          challengerRound += 1;
          if (challengerRound > 1) challengerSawFirstRound.push(existsSync(join(req.cwd, 'first-round.txt')));
          else writeFileSync(join(req.cwd, 'first-round.txt'), 'kept\n');
          writeFileSync(join(req.cwd, 'calc.mjs'), 'export function sum(a, b) { return a + b; }\n');
          return { answer: 'Challenger attempt.' };
        }
        if (req.role === 'reviewer' && !reviewed) {
          reviewed = true;
          return { answer: JSON.stringify({ verdict: 'changes_requested', findings: [{ severity: 'major', cause: 'code', location: 'calc.mjs:1', evidence: 'Needs another round', fix: 'Revise sum' }] }) };
        }
        return { answer: JSON.stringify({ verdict: 'approved', summary: 'Verified.', findings: [], verified: [1] }) };
      },
    });

    const rt = makeRuntime(dir, {}, { backend });
    runtimes.push(rt);
    const project = await rt.projects.register({ repoPath, name: 'ArenaRounds' }, 'test');
    rt.agents.create({ name: 'ClaudeLead', role: 'Lead developer', provider: 'claude-code', roleKinds: ['developer'] }, 'test');
    rt.agents.create({ name: 'CodexLead', role: 'Senior engineer', provider: 'codex', roleKinds: ['developer', 'engineer'] }, 'test');
    rt.agents.create({ name: 'ClaudeRev', role: 'Code reviewer', provider: 'claude-code', roleKinds: ['reviewer'] }, 'test');
    const item = rt.workItems.create({
      projectId: project.id, type: 'subtask', template: rt.workflows.get('small').key,
      title: 'Implement sum(a, b) in calc.mjs', description: 'Return the arithmetic sum of a and b.',
      acceptance: ['sum(2, 3) returns 5'], acceptanceChecks: [[{ kind: 'test' }]],
      runPolicy: { weight: 'heavy', weightReason: 'Core arithmetic engine', arena: true },
    }, 'user');

    await rt.orchestrator.start(item.id, 'user');
    await settle(rt);

    expect(round).toBeGreaterThan(1);
    // The second challenger is the same task's next round (later ones belong to follow-up items).
    expect(challengerSawFirstRound[0]).toBe(true);
    expect(rt.events.readAfter({ projectId: project.id }).filter((e) => e.type === 'run.speculative_tournament_completed').map((e) => (e.payload as { winner: string }).winner)).toContain('challenger');
  });
});
