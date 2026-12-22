import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunResult } from '@orqestria/providers';
import type { ProviderProbeRunner } from '../src/execution/providerProbe.ts';
import { machineNode, parseChecks, runCommandCheck, runTestCheck, testCheckCommand } from '../src/roadmap/checks.ts';
import { TryoutService } from '../src/tryout.ts';
import { cleanup, scratchDir } from './helpers.ts';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) cleanup(dir); });
const directory = () => { const dir = scratchDir(); dirs.push(dir); return dir; };
const signal = () => new AbortController().signal;
const result = (extra: Partial<RunResult> = {}): RunResult => ({ exitCode: 2, signal: null, timedOut: false, cancelled: false,
  pgid: 1234, durationMs: 45, stdout: '', stderr: 'compiler: incompatible units', truncated: false, ...extra });
const previews = { enabled: () => true, capture: vi.fn(), run: vi.fn() };

describe('project verification execution receipts', () => {
  it('does not accept host execution provenance from a model check definition', () => {
    const checked = { criterionId: 'units', kind: 'command', argv: ['compiler'], execution: { runner: 'project_verification', state: 'completed', exitCode: 0 } };
    const parsed = parseChecks(`\`\`\`orqestria-checks\n${JSON.stringify([checked])}\n\`\`\``, new Set(['units']));
    expect(parsed.checks.every(check => !Object.hasOwn(check, 'execution'))).toBe(true);
  });
  it.each([
    ['completed', { exitCode: 2 }],
    ['uncertain', { exitCode: null, signal: 'SIGTERM', timedOut: true }],
    ['uncertain', { exitCode: null, signal: 'SIGTERM', cancelled: true }],
    ['not_started', { exitCode: null, pgid: undefined }],
  ] as const)('preserves a %s process outcome independently of check success', async (state, fields) => {
    const cwd = directory();
    const outcome = await runCommandCheck({ criterionId: 'units', kind: 'command', argv: ['compiler', 'measurements.src'] },
      { cwd, signal: signal(), run: async () => result(fields), projectVerification: true });
    expect(outcome).toMatchObject({ execution: { runner: 'project_verification', state, argv: ['compiler', 'measurements.src'],
      exitCode: fields.exitCode, durationMs: 45 } });
    expect(outcome.result).not.toBe('passed');
  });

  it('routes command checks through the shared host runner and keeps bounded, masked diagnostics', async () => {
    const cwd = directory();
    const runProgram = vi.fn<ProviderProbeRunner['runProgram']>(async () => result({ stderr: 'compiler: incompatible units\nprivate-project-key', stdout: 'x'.repeat(20_000) }));
    const service = new TryoutService({ previews, runProgram });
    const checked = await service.runWithoutApp({ cwd, checks: [{ criterionId: 'units', kind: 'command', argv: ['missing-compiler', 'measurements.src'] }],
      signal: signal(), projectKeys: { ACCESS_KEY: 'private-project-key' } });
    expect(runProgram).toHaveBeenCalledOnce();
    expect(runProgram.mock.calls[0]).toEqual(['missing-compiler', ['measurements.src'], expect.objectContaining({ cwd,
      reachesOwnServers: true, projectKeys: { ACCESS_KEY: 'private-project-key' } })]);
    expect(checked.checks[0]?.outcome).toMatchObject({ result: 'failed', execution: { runner: 'project_verification', state: 'completed', exitCode: 2 } });
    expect(checked.report).toContain('compiler: incompatible units');
    expect(checked.report).toContain('"exitCode":2');
    expect(checked.report).not.toContain('private-project-key');
    expect(checked.report.length).toBeLessThan(10_000);
  });

  it('gives a named test only its generated report directory in addition to the normal project scope', async () => {
    const cwd = directory();
    mkdirSync(join(cwd, 'test'));
    writeFileSync(join(cwd, 'test', 'units.test.mjs'), "import { test } from 'node:test'; test('converts units', () => {});\n");
    const runProgram = vi.fn<ProviderProbeRunner['runProgram']>(async () => result());
    const service = new TryoutService({ previews, runProgram });
    const checked = await service.runWithoutApp({ cwd, checks: [{ criterionId: 'units', kind: 'test', file: 'test/units.test.mjs', name: 'converts units' }], signal: signal() });
    expect(runProgram).toHaveBeenCalledOnce();
    const [binary, args, options] = runProgram.mock.calls[0]!;
    expect(binary).toBe(process.execPath);
    expect(args).toContain('--test');
    expect(options).toMatchObject({ cwd, reachesOwnServers: true, writePaths: [expect.stringContaining('orqestria-check-')] });
    expect(checked.checks[0]?.outcome).toMatchObject({ execution: { runner: 'project_verification', state: 'completed' } });
  });
});

describe('named checks in projects with several test runners', () => {
  it('checks the selected command for destructive database use even when the default test script selects another runner', async () => {
    const cwd = directory();
    mkdirSync(join(cwd, 'tests'));
    writeFileSync(join(cwd, 'artisan'), '<?php');
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ scripts: { test: 'vitest' }, devDependencies: { vitest: '^5' } }));
    writeFileSync(join(cwd, 'phpunit.xml'), '<phpunit><php><env name="DB_CONNECTION" value="sqlite"/><env name="DB_DATABASE" value="database/kept.sqlite"/></php></phpunit>');
    writeFileSync(join(cwd, 'tests', 'SensorTest.php'), '<?php use Illuminate\\Foundation\\Testing\\RefreshDatabase; class SensorTest { use RefreshDatabase; }');
    const run = vi.fn<ProviderProbeRunner['runProgram']>(async () => result());
    const outcome = await runTestCheck({ criterionId: 'units', kind: 'test', file: 'tests/SensorTest.php', name: 'SensorTest::test_units' }, { cwd, signal: signal(), run, projectVerification: true });
    expect(run).not.toHaveBeenCalled();
    expect(outcome.result).toBe('not_run');
  });

  it('uses the adapter supporting the named file, not the first project dependency', () => {
    const cwd = directory();
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ devDependencies: { vitest: '^5', jest: '^30' } }));
    writeFileSync(join(cwd, 'phpunit.xml'), '<phpunit/>');
    writeFileSync(join(cwd, 'SensorTest.php'), '<?php');
    expect(testCheckCommand(cwd, { criterionId: 'units', kind: 'test', file: 'SensorTest.php', name: 'SensorTest::test_units' }, join(cwd, 'report')))
      .toMatchObject({ framework: 'phpunit', argv: ['vendor/bin/phpunit', '--filter', expect.any(String), expect.any(String), join(cwd, 'SensorTest.php')] });
  });

  it('uses an explicitly imported runner for a command-line tool in a mixed project', () => {
    const cwd = directory();
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ devDependencies: { vitest: '^5' } }));
    writeFileSync(join(cwd, 'units.test.mjs'), "import { test } from 'node:test'; test('units', () => {});\n");
    expect(testCheckCommand(cwd, { criterionId: 'units', kind: 'test', file: 'units.test.mjs', name: 'units' }, join(cwd, 'report'))?.framework).toBe('node');
  });

  // 2026-12-14: in the signed Mac app the bundled node may not load a project's native modules (rolldown under Vitest),
  // so every named Vitest check failed while `npm run test` passed. A named check runs on the node the project's tests use.
  it('runs a named Vitest or node:test check on the machine node, not on the app bundled one', () => {
    const cwd = directory();
    const bin = directory();
    writeFileSync(join(bin, 'node'), '#!/bin/sh\n');
    chmodSync(join(bin, 'node'), 0o755);
    const node = machineNode({ PATH: bin, HOME: bin });
    expect(node).toBe(join(bin, 'node'));
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ devDependencies: { vitest: '^5' } }));
    writeFileSync(join(cwd, 'units.test.ts'), "import { test } from 'vitest'; test('units', () => {});\n");
    writeFileSync(join(cwd, 'cli.test.mjs'), "import { test } from 'node:test'; test('cli', () => {});\n");
    expect(testCheckCommand(cwd, { criterionId: 'u', kind: 'test', file: 'units.test.ts', name: 'units' }, join(cwd, 'report'), node)?.argv[0]).toBe(node);
    expect(testCheckCommand(cwd, { criterionId: 'c', kind: 'test', file: 'cli.test.mjs', name: 'cli' }, join(cwd, 'report'), node)?.argv[0]).toBe(node);
  });

  it('leaves an ambiguous named check to an explicit command instead of guessing a runner', () => {
    const cwd = directory();
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ devDependencies: { vitest: '^5', jest: '^30' } }));
    writeFileSync(join(cwd, 'units.test.ts'), "test('units', () => {});\n");
    expect(testCheckCommand(cwd, { criterionId: 'units', kind: 'test', file: 'units.test.ts', name: 'units' }, join(cwd, 'report'))).toBeNull();
  });
});
