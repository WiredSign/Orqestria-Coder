import { describe, expect, it } from 'vitest';
import { orderDiffByRisk, riskSignal, sensitivePatterns } from '../src/workflow/riskSignals.ts';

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
