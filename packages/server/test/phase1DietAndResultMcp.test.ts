import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_TEAM, UNITY_SPECIALIST_SKILL_ADDITIONS } from '../src/defaultTeam.ts';
import type { ExecutionBackend } from '../src/execution/backend.ts';
import {
  EXECUTION_POLICY_RULES,
  PLAIN_SUMMARY_RULE,
  executionPolicyBlock,
  scopedExecutionPolicyBlock,
  scopedExecutionPolicyCriteria,
} from '../src/executionPolicy.ts';
import { createHttpServer } from '../src/http.ts';
import type { Runtime } from '../src/runtime.ts';
import { buildLeadPrompt, buildReviewerPrompt } from '../src/workflow/prompts.ts';
import { PHASE_RESULT_MCP_NAME, PHASE_RESULT_MCP_PATH } from '../src/workflow/resultMcp.ts';
import { resolveStep } from '../src/workflow/steps.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const here = dirname(fileURLToPath(import.meta.url));
const serverSrc = resolve(here, '../src');

const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
});

describe('Phase 1A — defaultTeam JSON persona extraction', () => {
  it('stores core personas in src/team/personas.json and keeps defaultTeam.ts compact (< 350 lines)', () => {
    const personasPath = join(serverSrc, 'team/personas.json');
    expect(existsSync(personasPath)).toBe(true);
    const parsed = JSON.parse(readFileSync(personasPath, 'utf8')) as Array<{ name: string; role: string; persona: Record<string, string> }>;
    expect(parsed.length).toBeGreaterThanOrEqual(45);
    expect(parsed[0]?.name).toBe('Leo');
    expect(parsed.some((m) => m.name === 'Aria' && (m.persona.thinkingDna ?? '').includes('Dieter Rams'))).toBe(true);
    expect(parsed.some((m) => m.name === 'Tessa' && m.role.includes('Game designer'))).toBe(true);

    const tsLines = readFileSync(join(serverSrc, 'defaultTeam.ts'), 'utf8').split('\n').length;
    expect(tsLines).toBeLessThan(350);

    const jett = DEFAULT_TEAM.find((m) => m.name === 'Jett')!;
    for (const extra of UNITY_SPECIALIST_SKILL_ADDITIONS.Jett) {
      expect(jett.skills.some((s) => s.name === extra.name)).toBe(true);
    }
  });
});

describe('Phase 1B — capability- and phase-scoped execution policy', () => {
  it('omits irrelevant capability paragraphs on documentation, merge_resolution, and non-DB/non-publish runs while preserving core safety rules', () => {
    const full = executionPolicyBlock();
    const docPolicy = scopedExecutionPolicyBlock({ phaseId: 'documentation', assignedServers: [] });
    expect(docPolicy).toContain(PLAIN_SUMMARY_RULE);
    expect(docPolicy).toContain('Database destruction, reset, truncation');
    expect(docPolicy).toContain('Preserve other people’s and agents’ changes');
    expect(docPolicy).not.toContain('orqestria_dbhub');
    expect(docPolicy).not.toContain('orqestria_publish');
    expect(docPolicy).not.toContain('orqestria-error-reporter v1');
    expect(docPolicy).not.toContain('query Context7');
    expect(docPolicy.length).toBeLessThan(full.length - 1800);

    const implNoDbOrPublish = scopedExecutionPolicyBlock({
      phaseId: 'implementation',
      assignedServers: ['context7', PHASE_RESULT_MCP_NAME],
    });
    expect(implNoDbOrPublish).toContain('query Context7');
    expect(implNoDbOrPublish).toContain('orqestria-error-reporter v1');
    expect(implNoDbOrPublish).not.toContain('orqestria_dbhub');
    expect(implNoDbOrPublish).not.toContain('orqestria_publish');

    const implWithDbAndPublish = scopedExecutionPolicyBlock({
      phaseId: 'implementation',
      assignedServers: ['orqestria_dbhub', 'orqestria_publish'],
    });
    expect(implWithDbAndPublish).toContain('orqestria_dbhub');
    expect(implWithDbAndPublish).toContain('orqestria_publish');

    const docCriteria = scopedExecutionPolicyCriteria({ phaseId: 'documentation', assignedServers: [] });
    expect(docCriteria.join('\n')).not.toContain('DBHub connection');
    expect(docCriteria.join('\n')).not.toContain('For deployment work, monitoring integration');
    expect(docCriteria.join('\n')).not.toContain('Context7 lookup evidence');

    // Zero-arg call remains 100% identical to full policy.
    expect(scopedExecutionPolicyBlock()).toBe(full);
    expect(EXECUTION_POLICY_RULES.length).toBeGreaterThanOrEqual(16);
  });

  it('wires scoped policy and rubric criteria into buildLeadPrompt and buildReviewerPrompt', async () => {
    const dir = scratchDir();
    const repo = await makeRepo(dir);
    const rt = makeRuntime(dir);
    runtimes.push(rt);
    const agent = rt.agents.create({ name: 'Cleo', role: 'Documentation writer', provider: 'claude-code' }, 't');
    const project = await rt.projects.register({ name: 'WarehouseOps', repoPath: repo }, 't');
    const item = rt.workItems.create({
      projectId: project.id,
      type: 'task',
      title: 'Update warehouse receiving handbook',
      description: 'Document pallet barcode scanning workflow.',
      acceptance: ['Handbook covers damaged-shipment quarantine'],
    }, 't');

    const leadPrompt = buildLeadPrompt({
      agent,
      project,
      item,
      phase: resolveStep('documentation'),
      attempt: 1,
      context: [],
      findings: [],
      humanNotes: [],
      assignedServers: [PHASE_RESULT_MCP_NAME],
    });
    const reviewerPrompt = buildReviewerPrompt({
      agent,
      item,
      phase: resolveStep('documentation'),
      artifact: { kind: 'document', content: 'Summary.\n\nPallet workflow details.', hash: 'a'.repeat(64) },
      assignedServers: [PHASE_RESULT_MCP_NAME],
    });

    expect(leadPrompt).not.toContain('orqestria_dbhub');
    expect(leadPrompt).not.toContain('orqestria_publish');
    expect(reviewerPrompt).not.toContain('orqestria_dbhub');
    expect(reviewerPrompt).not.toContain('For deployment work, monitoring integration');
  });
});

describe('Phase 1C — PhaseResultBroker (orqestria_result) structured MCP submission', () => {
  it.each([['ends well', false], ['runs out of time after submitting', true]])('validates and accepts structured plans and reviews via MCP with zero blockRetry re-runs when prose has no JSON fence and the review run %s', async (_how, timesOut) => {
    const dir = scratchDir();
    const repo = await makeRepo(dir);
    let planCalls = 0;
    let reviewCalls = 0;
    let boundPort = 0;

    const customBackend: ExecutionBackend = {
      name: 'mcp-result-test',
      async run(req) {
        const def = req.mcp?.claude?.definitions?.[PHASE_RESULT_MCP_NAME] as { url?: string; headers?: Record<string, string> } | undefined;
        expect(def).toBeDefined();
        expect(def?.url).toBe(`http://127.0.0.1:${boundPort}${PHASE_RESULT_MCP_PATH}`);
        const auth = def?.headers?.Authorization ?? '';

        const callMcp = async (method: string, params: Record<string, unknown> = {}) => {
          const resp = await fetch(`http://127.0.0.1:${boundPort}${PHASE_RESULT_MCP_PATH}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: auth },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
          });
          return await resp.json() as {
            result?: {
              tools?: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }>;
              isError?: boolean;
              structuredContent?: unknown;
              content?: Array<{ text: string }>;
            };
          };
        };

        const listed = await callMcp('tools/list');
        expect(listed.result?.tools?.every((t) => t.annotations?.readOnlyHint === true)).toBe(true);

        if (listed.result?.tools?.some((t) => t.name === 'submit_plan')) {
          planCalls += 1;
          // 1. First submit a cyclic plan — broker rejects immediately in-turn without needing retryBlock!
          const bad = await callMcp('tools/call', {
            name: 'submit_plan',
            arguments: {
              items: [
                { key: 'a', title: 'Step A', type: 'task', priority: 'medium', description: 'Plain summary.\n\nDetails.', acceptance: ['A works'], dependsOn: ['b'] },
                { key: 'b', title: 'Step B', type: 'task', priority: 'medium', description: 'Plain summary.\n\nDetails.', acceptance: ['B works'], dependsOn: ['a'] },
              ],
            },
          });
          expect(bad.result?.isError).toBe(true);

          // 2. Now submit a valid plan in the same turn and return plain prose with NO JSON!
          const good = await callMcp('tools/call', {
            name: 'submit_plan',
            arguments: {
              items: [
                {
                  key: 'cold-chain-alert',
                  title: 'Add cold-chain temperature excursion alert',
                  type: 'task',
                  priority: 'high',
                  description: 'We alert warehouse staff when a refrigerated shipment exceeds safe limits.\n\nReads sensor telemetry and emits an excursion event.',
                  acceptance: ['Sensor reading above 8C creates an excursion record'],
                  dependsOn: [],
                },
              ],
            },
          });
          expect(good.result?.isError).toBeFalsy();
          return {
            ok: true,
            processStarted: true,
            exitCode: 0,
            cancelled: false,
            timedOut: false,
            quota: [],
            log: '',
            durationMs: 12,
            answer: 'I submitted the validated cold-chain plan through orqestria_result.',
            model: 'opus',
          };
        }

        reviewCalls += 1;
        const rev = await callMcp('tools/call', {
          name: 'submit_review',
          arguments: {
            verdict: 'approved',
            summary: 'The cold-chain plan covers temperature thresholds clearly and stays small.',
            details: 'Checked plan items and acceptance criteria via submit_plan artifact.',
            findings: [],
            verified: [],
          },
        });
        expect(rev.result?.isError).toBeFalsy();
        return {
          ok: !timesOut,
          processStarted: true,
          exitCode: timesOut ? null : 0,
          cancelled: false,
          timedOut: timesOut,
          ...(timesOut ? { errorClass: 'timeout' as const, reachedOutside: false } : {}),
          quota: [],
          log: '',
          durationMs: 10,
          answer: 'Looks solid! Submitted my review via orqestria_result with no JSON fence.',
          model: 'opus',
        };
      },
    };

    const rt = makeRuntime(dir, {}, { backend: customBackend });
    runtimes.push(rt);

    const server = createHttpServer(rt, { token: 'test-owner-token' });
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
    const address = server.address();
    boundPort = typeof address === 'object' && address ? address.port : 0;

    try {
      const project = await rt.projects.register({ name: 'ColdChain', repoPath: repo }, 't');
      rt.agents.create({ name: 'Orion', role: 'Software architect', provider: 'claude-code' }, 't');
      rt.agents.create({ name: 'Maya', role: 'Code reviewer', provider: 'claude-code' }, 't');

      const epic = rt.workItems.create({
        projectId: project.id,
        type: 'epic',
        title: 'Cold-chain monitoring rollout',
        description: 'Monitor vaccine refrigerator temperatures across depots.',
        acceptance: ['Plan covers excursion alerting'],
      }, 't');

      await rt.orchestrator.start(epic.id, 't');
      await rt.orchestrator.waitForIdle();
      const finishedEpic = rt.workItems.get(epic.id);
      expect(finishedEpic.state).toBe('validating');
      const children = rt.workItems.list(project.id).filter((w) => w.parentId === epic.id);
      expect(children.map((c) => c.title)).toEqual(['Add cold-chain temperature excursion alert']);

      // Zero blockRetry re-runs! Both lead and reviewer succeeded in 1 execution each despite returning pure prose!
      expect(rt.db.prepare('SELECT DISTINCT verdict FROM reviews').all()).toEqual([{ verdict: 'approved' }]);
      expect(planCalls).toBe(1);
      expect(reviewCalls).toBeGreaterThanOrEqual(1);
      const retryExecutions = rt.db.prepare("SELECT COUNT(*) AS n FROM executions WHERE step_key LIKE '%:retry%'").get() as { n: number };
      expect(retryExecutions.n).toBe(0);
    } finally {
      await new Promise<void>((res) => server.close(() => res()));
    }
  });
});
