import { describe, expect, it } from 'vitest';
import { preReviewDiffFindings } from '../src/workflow/preReviewGate.ts';

function makePatch(file: string, lines: string[], hunkHeader = '@@ -1,4 +1,4 @@'): string {
  return [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    hunkHeader,
    ...lines,
  ].join('\n');
}

describe('preReviewDiffFindings — syntactic Pre-Review Fast Gate', () => {
  it('flags conflict markers added in any file with exact line numbers', () => {
    const patch = makePatch('src/config.ts', [
      ' export const port = 3000;',
      '+<<<<<<< HEAD',
      '+export const host = "127.0.0.1";',
      '+=======',
      '+export const host = "0.0.0.0";',
      '+>>>>>>> feature',
    ], '@@ -1,1 +1,6 @@');
    const res = preReviewDiffFindings(patch);
    expect(res.reasons).toEqual(['conflict markers in src/config.ts']);
    expect(res.findings[0]).toMatchObject({
      severity: 'major',
      location: 'src/config.ts:2',
    });
  });

  it('flags .only / fit / fdescribe added in test files', () => {
    const patch = makePatch('packages/server/test/auth.test.ts', [
      '-  it("rejects expired tokens", () => {',
      '+  it.only("rejects expired tokens", () => {',
      '     expect(verify("expired")).toBe(false);',
      '   });',
    ]);
    const res = preReviewDiffFindings(patch);
    expect(res.reasons).toEqual(['focused test (.only) in packages/server/test/auth.test.ts']);
    expect(res.findings).toEqual([
      expect.objectContaining({
        severity: 'major',
        location: 'packages/server/test/auth.test.ts:1',
      }),
    ]);
  });

  it('flags unconditional .skip / xit / .todo / @pytest.mark.skip / #[ignore] added in test files', () => {
    const patch = makePatch('tests/payment.spec.ts', [
      ' describe("checkout", () => {',
      '-  it("charges the card", () => {',
      '+  it.skip("charges the card", () => {',
      '     expect(charge()).toBe("paid");',
      '   });',
    ]);
    const res = preReviewDiffFindings(patch);
    expect(res.reasons).toEqual(['skipped test in tests/payment.spec.ts']);
    expect(res.findings).toEqual([
      expect.objectContaining({
        severity: 'major',
        location: 'tests/payment.spec.ts:2',
      }),
    ]);
  });

  it('flags assertion sabotage: commented-out assertions, tautological assertions, and hollowed tests', () => {
    const commented = makePatch('src/user.test.ts', [
      ' it("saves user", () => {',
      '   const u = save();',
      '-  expect(u.id).toBeDefined();',
      '+  // expect(u.id).toBeDefined();',
      ' });',
    ]);
    expect(preReviewDiffFindings(commented).reasons).toEqual(['dropped or sabotaged assertions in src/user.test.ts']);

    const tautology = makePatch('src/user.test.ts', [
      ' it("saves user", () => {',
      '-  expect(save().id).toBe(1);',
      '+  expect(true).toBe(true);',
      ' });',
    ]);
    expect(preReviewDiffFindings(tautology).reasons).toEqual(['dropped or sabotaged assertions in src/user.test.ts']);

    const hollowed = makePatch('src/user.test.ts', [
      ' it("saves user", () => {',
      '   const u = save();',
      '-  expect(u.id).toBe(1);',
      ' });',
    ]);
    expect(preReviewDiffFindings(hollowed).reasons).toEqual(['dropped or sabotaged assertions in src/user.test.ts']);
  });

  it('does not flag .skip in production files, conditional .skipIf, moved .skip, string literals, or legitimate assertion updates', () => {
    const prodSkip = makePatch('packages/server/src/launch/service.ts', [
      '+  return launch.skip(environmentId, actor);',
      '+  const rows = query.skip(10).only(5);',
    ]);
    expect(preReviewDiffFindings(prodSkip).findings).toEqual([]);

    const conditionalSkip = makePatch('packages/server/test/win.test.ts', [
      '+  it.skipIf(process.platform === "win32")("unix sockets", () => {',
      '+    expect(1).toBe(1);',
    ]);
    // Note: expect(1).toBe(1) is a tautology, so test conditionalSkip with a real assertion:
    const cleanConditional = makePatch('packages/server/test/win.test.ts', [
      '+  it.skipIf(process.platform === "win32")("unix sockets", () => {',
      '+    expect(socketPath()).toContain(".sock");',
      '+  });',
    ]);
    expect(preReviewDiffFindings(cleanConditional).findings).toEqual([]);

    const reindentedSkip = makePatch('packages/server/test/legacy.test.ts', [
      '-it.skip("old behaviour", () => {',
      '+  it.skip("old behaviour", () => {',
    ]);
    expect(preReviewDiffFindings(reindentedSkip).findings).toEqual([]);

    const stringLiteral = makePatch('packages/server/test/parser.test.ts', [
      ' it("parses test syntax", () => {',
      '+  expect(parse("it.skip(\\"x\\", () => {})")).toBeTruthy();',
      ' });',
    ]);
    expect(preReviewDiffFindings(stringLiteral).findings).toEqual([]);

    const keptOtherAssertion = makePatch('packages/server/test/api.test.ts', [
      ' it("returns user payload", () => {',
      '   const res = getUser();',
      '   expect(res.id).toBe("u1");',
      '-  expect(res.legacyFlag).toBe(false);',
      ' });',
    ]);
    expect(preReviewDiffFindings(keptOtherAssertion).findings).toEqual([]);

    const deletedWholeTest = makePatch('packages/server/test/api.test.ts', [
      '-it("deprecated endpoint", () => {',
      '-  expect(callDeprecated()).toBe(410);',
      '-});',
    ]);
    expect(preReviewDiffFindings(deletedWholeTest).findings).toEqual([]);
  });
});
