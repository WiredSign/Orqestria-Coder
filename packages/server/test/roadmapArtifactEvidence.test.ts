import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runProcess } from '@orqestria/providers';
import { runCommandCheck } from '../src/roadmap/checks.ts';
import type { CheckDef } from '../src/roadmap/types.ts';
import { cleanup, scratchDir } from './helpers.ts';

type CommandCheck = Extract<CheckDef, { kind: 'command' }>;
const retained = JSON.parse(readFileSync(new URL('./fixtures/roadmap-evidence-2584.json', import.meta.url), 'utf8')) as {
  definition: CommandCheck; files: Record<string, string>;
};
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) cleanup(dir); });
function fixture(files = retained.files) {
  const dir = scratchDir(); dirs.push(dir);
  mkdirSync(join(dir, 'docs'));
  for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
  return dir;
}
function run(definition: CommandCheck, cwd: string) {
  return runCommandCheck({ ...definition, argv: [process.execPath, ...definition.argv.slice(1)] }, {
    cwd, signal: new AbortController().signal, run: runProcess,
  });
}
// Regression replay only: exact observed consumer paths, preserving every original assertion.
function corrected(): CommandCheck {
  const argv = [...retained.definition.argv];
  argv[3] = argv[3]!.replace("const evidence=JSON.parse(r(file));", "const raw=JSON.parse(r(file));const evidence=file==='docs/browser-restart.json'?raw.result:raw;assert.equal(typeof evidence?.snapshot,'string');");
  return { ...retained.definition, argv };
}

describe('retained verification 2584 artifact boundary', () => {
  it('reproduces the original failure and passes only with the observed per-file envelope', async () => {
    const dir = fixture();
    const before = await run(retained.definition, dir);
    expect(before.result).toBe('failed');
    expect(before.log.join('\n')).toContain('undefined');
    expect((await run(corrected(), dir)).result).toBe('passed');
  });

  it.each(['missing', 'malformed', 'wrong-type', 'wrong-value', 'decoy-text'] as const)('rejects %s evidence rather than accepting a document that only mentions the expected result', async kind => {
    const files = { ...retained.files };
    if (kind === 'missing') delete files['docs/browser-restart.json'];
    else if (kind === 'malformed') files['docs/browser-restart.json'] = '{';
    else files['docs/browser-restart.json'] = JSON.stringify(kind === 'wrong-type' ? { result: { snapshot: 3600 } }
      : kind === 'wrong-value' ? { result: { snapshot: 'Munka Anyag 3 599 Ft' } }
        : { note: 'Munka Anyag 3 600 Ft', result: {} });
    expect((await run(corrected(), fixture(files))).result).toBe('failed');
  });

  it('keeps strict field and value assertions for an unrelated security report envelope', async () => {
    const dir = fixture({ 'docs/audit.json': JSON.stringify({ report: { findings: [{ severity: 'high' }] } }) });
    const def: CommandCheck = { criterionId: 'security-report', kind: 'command', argv: [process.execPath, '-e', "const a=require('node:assert/strict');const e=JSON.parse(require('node:fs').readFileSync('docs/audit.json'));a.equal(e.report.findings[0].severity,'high')"] };
    expect((await run(def, dir)).result).toBe('passed');
    writeFileSync(join(dir, 'docs/audit.json'), JSON.stringify({ summary: 'high severity', report: { findings: [] } }));
    expect((await run(def, dir)).result).toBe('failed');
  });
});
