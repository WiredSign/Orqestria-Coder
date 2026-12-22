/** The review walks the product: only a path that fails twice is a finding, and only its own passing resolves it. */
import { afterEach, expect, it, vi } from 'vitest';
import { ScriptedBackend } from '../src/execution/backend.ts';
import type { PreviewStart } from '../src/launch/service.ts';
import { REVIEW_FENCE } from '../src/projectReview/prompt.ts';
import type { CheckOutcome } from '../src/roadmap/checks.ts';
import type { CheckDef } from '../src/roadmap/types.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let rt: Runtime | undefined, dir: string | undefined;
afterEach(async () => { if (rt) { rt.projectReview.stop(); await rt.projectReview.idle(); await rt.roadmapVerifier.idle(); rt.close(); } if (dir) cleanup(dir); rt = undefined; });

const passed: CheckOutcome = { result: 'passed', log: ['ok'], failedStep: null, reason: null, pictures: [] };
const failed: CheckOutcome = { result: 'failed', log: ['2. click "Export"'], failedStep: 1, reason: 'no "Export"', pictures: [] };
const browser = { kind: 'browser', effect: 'local', steps: [{ goto: '/' }, { click: 'Export' }, { expectText: 'Report sent' }] };
const command = { kind: 'command', argv: ['node', 'cli.js', 'report'], expectExit: 0, expectStdout: 'total' };

async function setup(options: { check?: object; correction?: object[]; outcome: (def: CheckDef, call: number) => CheckOutcome; start?: PreviewStart; findings?: object[] }) {
  dir = scratchDir();
  let calls = 0;
  const ran: CheckDef[] = [];
  const run = async (def: CheckDef) => { ran.push(def); return options.outcome(def, ++calls); };
  const launch = { startForCheck: vi.fn(async (): Promise<PreviewStart> => options.start ?? { state: 'running', environmentId: 'e', url: 'http://app', dbCopy: true, env: {} }), release: vi.fn(async () => {}) };
  const backend = new ScriptedBackend({ script: (req) => ({ answer: req.prompt.includes('FAILED JOURNEYS')
    ? `\`\`\`orqestria-checks\n${JSON.stringify(options.correction ?? [])}\n\`\`\``
    : `\`\`\`${REVIEW_FENCE}\n${JSON.stringify({ verdict: 'on_track', summary: 'Fine.', findings: options.findings ?? [], journeys: [{ title: 'Send a report', check: options.check ?? browser }] })}\n\`\`\`` }) });
  rt = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend, roadmapChecks: { launch: () => launch, runners: { browser: run, api: run, test: run, command: run }, prepareTests: async () => undefined } });
  rt.monitor.recordProbe((['claude-code', 'codex', 'antigravity'] as const).map((provider) => ({ provider, window: 'synthetic', source: 'test', usedPercent: 0, observedAt: new Date().toISOString() })));
  const runtime = rt;
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Ledger' }, 'test');
  const lead = rt.agents.create({ name: 'Orion', role: 'Project lead', provider: 'codex' }, 'test');
  rt.projectLead.update(project.id, { agentId: lead.id, autonomy: 'auto', instructions: '', expectedRevision: 0 }, 'test');
  rt.roadmap.updatePlan(project.id, { goal: 'Reports leave the app', expectedVersion: rt.roadmap.plan(project.id).version }, 'test');
  const review = async () => { runtime.projectReview.reviewNow(project.id, 'gabor'); await runtime.projectReview.idle(); return runtime.projectReview.view(project.id); };
  return { review, ran, launch };
}

it('a path that fails twice is a certain finding, and it is solved only when the path works', async () => {
  let works = false;
  const s = await setup({ outcome: () => (works ? passed : failed) });
  const first = await s.review();
  expect(s.ran).toHaveLength(2);
  expect(first.lastDone?.journeys).toMatchObject([{ title: 'Send a report', result: 'failed', reason: 'no "Export"' }]);
  expect(first.findings).toMatchObject([{ kind: 'unusable', impact: 'blocks_goal', certainty: 'certain', proven: true, journey: 'Send a report' }]);
  expect((await s.review()).findings.map((f) => f.id)).toEqual([first.findings[0]!.id]);
  works = true;
  expect(await s.review()).toMatchObject({ findings: [], resolvedCount: 1 });
});

it('a path its author got wrong is corrected and walked again, with no finding', async () => {
  const right = { ...browser, criterionId: 'journey-1', steps: [{ goto: '/' }, { click: 'Send' }, { expectText: 'Report sent' }] };
  const s = await setup({ correction: [right], outcome: (def) => (JSON.stringify(def).includes('"Send"') ? passed : failed) });
  expect(await s.review()).toMatchObject({ findings: [], lastDone: { journeys: [{ result: 'passed' }] } });
});

it('says why when the app did not start, and claims nothing', async () => {
  const s = await setup({ outcome: () => passed, start: { state: 'not_started', reason: 'No start command' } });
  expect(await s.review()).toMatchObject({ findings: [], lastDone: { journeys: [{ result: 'not_run', reason: 'No start command' }] } });
});

it('walks a product without screens by its commands', async () => {
  const s = await setup({ check: command, outcome: () => failed });
  expect((await s.review()).findings).toHaveLength(1);
  expect(s.launch.startForCheck).not.toHaveBeenCalled();
});

it.each([['external', { ...browser, effect: 'external' }], ['undeclared', { ...browser, effect: undefined }]])('does not walk a path whose effect is %s', async (_name, check) => {
  const s = await setup({ check, outcome: () => failed });
  expect(await s.review()).toMatchObject({ findings: [], lastDone: { journeys: [{ result: 'not_run' }] } });
  expect(s.ran).toEqual([]);
});

const guess = { kind: 'unusable', impact: 'blocks_goal', title: 'Reports may not be sent', what: 'w', consequence: 'c', evidence: [{ type: 'file', path: 'README.md' }], certainty: 'certain', next: 'fix', ownerField: 'none', journey: 'Send a report' };
it('a walked path proves the lead’s assumption, or takes it back', async () => {
  const s = await setup({ findings: [guess], outcome: () => failed });
  expect((await s.review()).findings).toMatchObject([{ title: 'Reports may not be sent', proven: true, journey: 'Send a report' }]);
});
it('drops an assumption the path refuted', async () => {
  const s = await setup({ findings: [guess], outcome: () => passed });
  expect((await s.review()).findings).toEqual([]);
});
