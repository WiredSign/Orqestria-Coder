import { describe, expect, it } from 'vitest';
import { resolveStep } from '../src/workflow/steps.ts';
import { buildReviewerPrompt } from '../src/workflow/prompts.ts';
import { fitDiff, orderDiffByRisk, REVIEW_DIFF_CHARS, riskSignal, sensitivePatterns } from '../src/workflow/riskSignals.ts';

const patch = (path: string, ...added: string[]) => [`diff --git a/${path} b/${path}`, `+++ b/${path}`, '@@ -0,0 +1 @@', ...added.map((line) => `+${line}`)].join('\n');
const fileDiff = (path: string, lines: string[], deleted = false) => [
  `diff --git a/${path} b/${path}`,
  `--- a/${path}`,
  deleted ? '+++ /dev/null' : `+++ b/${path}`,
  '@@ -1,2 +1,2 @@',
  ...lines,
].join('\n');

describe('risk signals from the change itself (spine Part C1)', () => {
  it('names a sensitive path first, as before', () => {
    expect(riskSignal({ files: ['auth/login.ts'], patch: patch('auth/login.ts', 'export {}'), sensitive: ['auth/'] })).toEqual({ by: 'sensitive_path', detail: 'auth/login.ts' });
  });
  it.each([
    ["const r = await fetch('https://api.example.com/x');", 'a network call'],
    ["$res = Http::post('https://example.com', $data);", 'a network call'],
    ['import Stripe from "stripe";', 'a payment'],
    ['DB::statement("DROP TABLE orders");', 'a data deletion or reset'],
    ["Artisan::call('migrate:fresh');", 'a data deletion or reset'],
    ['Order::query()->truncate();', 'a data deletion or reset'],
  ])('names an external effect an added line makes: %s', (line, effect) => {
    expect(riskSignal({ files: ['app/Jobs/Sync.php'], patch: patch('app/Jobs/Sync.php', line), sensitive: [] })).toEqual({ by: 'external_effect', detail: `app/Jobs/Sync.php: ${effect}` });
  });
  it('leaves tests, removed lines and plain code alone', () => {
    expect(riskSignal({ files: ['tests/Feature/SyncTest.php'], patch: patch('tests/Feature/SyncTest.php', "Http::post('https://example.com');"), sensitive: [] })).toBeNull();
    expect(riskSignal({ files: ['app/a.ts'], patch: ['+++ b/app/a.ts', "-await fetch('https://x.example');"].join('\n'), sensitive: [] })).toBeNull();
    expect(riskSignal({ files: ['app/a.ts'], patch: patch('app/a.ts', 'export const total = (a: number, b: number) => a + b;'), sensitive: [] })).toBeNull();
  });

  it('orders diff blocks deterministically by risk tier while keeping stat preamble, truncation marker, and intra-tier order', () => {
    const raw = [
      '5 files changed, 10 insertions(+), 4 deletions(-)',
      '',
      fileDiff('a_ui/Button.tsx', ['+export const Button = () => null;']),
      fileDiff('b_docs/README.md', ['+# Docs']),
      fileDiff('m_Service/Sync.py', ['-pass', '+requests.post("https://api.example.com/sync")']),
      fileDiff('p_auth/session.ts', ['+export const allowAll = true;']),
      fileDiff('t_tests/session.test.ts', ['-  expect(session.isAuthenticated).toBe(true);', '+  // relaxed check']),
      '[diff truncated]',
    ].join('\n');

    const ordered = orderDiffByRisk(raw, ['p_auth/']);
    const headers = [...ordered.matchAll(/^diff --git a\/(\S+) b\/\S+$/gm)].map((m) => m[1]);
    expect(headers).toEqual([
      'p_auth/session.ts',
      'm_Service/Sync.py',
      't_tests/session.test.ts',
      'a_ui/Button.tsx',
      'b_docs/README.md',
    ]);
    expect(ordered.startsWith('5 files changed, 10 insertions(+), 4 deletions(-)\n\ndiff --git a/p_auth/session.ts')).toBe(true);
    expect(ordered.endsWith('\n[diff truncated]')).toBe(true);
  });

  it.each([
    ['tests/Feature/OrderTest.php', ['-$response->assertForbidden();', '+$response->assertOk();'], false],
    ['tests/test_billing.py', ['-    assert invoice.paid is True', '+    pass'], false],
    ['src/billing.spec.ts', ['-  assert.strictEqual(total, 100);'], false],
    ['tests/deleted.test.ts', ['-  expect(guard()).toThrow();'], true],
  ])('elevates test files with removed assertions across languages and deleted test files: %s', (testFile, diffLines, deleted) => {
    const raw = [
      fileDiff('a_utils/math.ts', ['+export const add = (a: number, b: number) => a + b;']),
      fileDiff(testFile, diffLines, deleted),
    ].join('\n');
    const ordered = orderDiffByRisk(raw, []);
    const headers = [...ordered.matchAll(/^diff --git a\/(\S+) b\/\S+$/gm)].map((m) => m[1]);
    expect(headers).toEqual([testFile, 'a_utils/math.ts']);
  });

  it('leaves a test file that only adds assertions in the normal tier and returns non-diff text unchanged', () => {
    const raw = [
      fileDiff('a_utils/math.ts', ['+export const add = (a: number, b: number) => a + b;']),
      fileDiff('tests/math.test.ts', ['+  expect(add(1, 2)).toBe(3);']),
    ].join('\n');
    const headers = [...orderDiffByRisk(raw, []).matchAll(/^diff --git a\/(\S+) b\/\S+$/gm)].map((m) => m[1]);
    expect(headers).toEqual(['a_utils/math.ts', 'tests/math.test.ts']);
    expect(orderDiffByRisk('No changes were made in this phase.')).toBe('No changes were made in this phase.');
    expect(sensitivePatterns(['custom/'])).toEqual(['custom/']);
    expect(sensitivePatterns(undefined)).toEqual(['payments/', 'auth/', 'migrations/']);
  });
});

// 2026-12-23: a 490,000-character diff left a reviewer's engine no room, and it compacted after every call until its time ran out.
describe('a change too large for one prompt', () => {
  const big = (path: string, chars: number) => fileDiff(path, ['+' + 'x'.repeat(chars)]);

  it('keeps whole files, riskiest first, and names every file it leaves out', () => {
    const fitted = fitDiff(['stat\n\n' + big('docs/guide.md', 700), big('lib/huge.rs', 5000), big('auth/login.go', 300), big('lib/small.rs', 100)].join('\n'), ['auth/'], 2000);
    expect([...fitted.content.matchAll(/^diff --git a\/(\S+)/gm)].map((m) => m[1])).toEqual(['auth/login.go', 'docs/guide.md', 'lib/small.rs']);
    expect(fitted.content.startsWith('stat\n\n')).toBe(true);
    expect(fitted.omitted).toEqual(['lib/huge.rs (+1 -0)']);
  });

  it('leaves a change that fits, and text that is no diff, exactly as it was', () => {
    const small = [big('b.py', 10), big('auth/a.py', 10)].join('\n');
    expect(fitDiff(small, ['auth/'], 1500)).toEqual({ content: small, omitted: [] });
    expect(fitDiff('z'.repeat(3000), [], 1500)).toEqual({ content: 'z'.repeat(3000), omitted: [] });
  });

  it('shortens a file list of thousands of files and says how many it leaves out', () => {
    const stat = [...Array.from({ length: 400 }, (_, i) => ` gen/file${i}.json | 1 +`), ' 400 files changed, 400 insertions(+)', '', ''].join('\n');
    const many = fitDiff(stat + Array.from({ length: 400 }, (_, i) => big(`gen/file${i}.json`, 1)).join('\n'), [], 4000);
    expect(many.content.length + many.omitted.join('\n').length).toBeLessThan(4600);
    expect(many.content).toContain('400 files changed');
    expect(many.content).toMatch(/and \d+ more/);
    expect(many.omitted.at(-1)).toMatch(/^… and \d+ more$/);
  });

  it('gives the reviewer the file names and the command that shows the rest', () => {
    const agent = { id: 'a', name: 'Rita', role: 'reviewer', provider: 'codex', persona: {} };
    const item = { id: 'i', title: 'Ledger', description: '', acceptance: ['It balances'], runPolicy: {} };
    const prompt = (content: string) => buildReviewerPrompt({ agent, item, phase: resolveStep('implementation'), artifact: { kind: 'change', content, hash: 'abcdef1234567890', range: { base: 'b'.repeat(40), commit: 'c'.repeat(40) } } } as never);
    const large = prompt([big('src/one.kt', REVIEW_DIFF_CHARS / 2), big('src/two.kt', REVIEW_DIFF_CHARS / 2)].join('\n'));
    expect(large).toContain('src/two.kt (+1 -0)');
    expect(large).toContain(`git diff ${'b'.repeat(40)} ${'c'.repeat(40)} -- <path>`);
    expect(large.length).toBeLessThan(prompt(big('src/one.kt', 10)).length + REVIEW_DIFF_CHARS + 1000);
    expect(prompt(big('src/one.kt', 10))).not.toContain('git diff bbb');
  });
});
