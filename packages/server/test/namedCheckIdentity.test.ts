import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { testCheckCommand, testCheckPassed } from '../src/roadmap/checks.ts';

// Exercise command construction and report identity without starting a runner or application.
// Retain these small source fixtures; the tests perform no database operations or cleanup.
let cwd: string;
const file = 'tests/DocumentIndexTest.php';
const method = 'test_indexes_only_authorized_documents';
const shortName = `DocumentIndexTest::${method}`;
const fullName = `Tests\\Search\\${shortName}`;
const def = (name = fullName) => ({ criterionId: 'document-access', kind: 'test' as const, file, name });
const expected = (name = fullName) => ({ cwd, file, name });
const xmlAttr = (value: string) => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('\n', '&#10;');
const testcase = (className = 'Tests\\Search\\DocumentIndexTest', testFile = file, body = '', testName = method) =>
  `<testcase class="${xmlAttr(className)}" classname="${xmlAttr(className.replaceAll('\\', '.'))}" name="${xmlAttr(testName)}" file="${xmlAttr(join(cwd, testFile))}">${body}</testcase>`;
const junit = (...cases: string[]) => `<testsuites><testsuite>${cases.join('')}</testsuite></testsuites>`;
function selectedBy(command: ReturnType<typeof testCheckCommand>, name: string): boolean {
  const filter = command?.argv[(command?.argv.indexOf('--filter') ?? -1) + 1];
  if (!filter?.startsWith('~') || !filter.endsWith('~')) return false;
  // PHPUnit's NameFilterIterator matches this regular expression against Class::method.
  // This is a command-construction probe, not an executed PHPUnit test.
  return new RegExp(filter.slice(1, -1)).test(name);
}

beforeAll(() => {
  cwd = mkdtempSync(join(tmpdir(), 'orqestria-named-check-identity-'));
  mkdirSync(join(cwd, 'tests'));
  writeFileSync(join(cwd, 'phpunit.xml'), '<phpunit />');
  writeFileSync(join(cwd, file), `<?php\nnamespace Tests\\Search;\nclass DocumentIndexTest extends \\PHPUnit\\Framework\\TestCase {\n public function ${method}(): void {}\n}\n`);
  writeFileSync(join(cwd, 'tests/OtherTest.php'), '<?php\n');
  writeFileSync(join(cwd, 'tests/document.test.ts'), '// identity-report fixture; never executed\n');
});

describe('named checks bind a repository file to the runner identity', () => {
  it('selects and verifies a fully qualified PHPUnit identity', () => {
    expect(selectedBy(testCheckCommand(cwd, def()), fullName)).toBe(true);
    expect(testCheckPassed('phpunit', junit(testcase()), 0, expected())).toBe(true);
  });

  it('keeps the documented short Class::method reference executable for a unique namespaced class in the named file', () => {
    expect(selectedBy(testCheckCommand(cwd, def(shortName)), fullName)).toBe(true);
  });

  it('verifies a short spelling only when the report identifies one passing canonical case in the named file', () => {
    expect(testCheckPassed('phpunit', junit(testcase()), 0, expected(shortName))).toBe(true);
    expect(testCheckPassed('phpunit', junit(testcase()), 0, expected(fullName))).toBe(true);
  });

  it('still accepts an actual unnamespaced Class::method identity', () => {
    expect(selectedBy(testCheckCommand(cwd, def(shortName)), shortName)).toBe(true);
    expect(testCheckPassed('phpunit', junit(testcase('DocumentIndexTest')), 0, expected(shortName))).toBe(true);
  });

  it('never counts zero, skipped, failed or multiple performed identities as one passing test', () => {
    for (const name of [fullName, shortName]) {
      for (const report of [junit(), junit(testcase(undefined, undefined, '<skipped />')),
        junit(testcase(undefined, undefined, '<failure>access leak</failure>')),
        junit(testcase(), testcase('Tests\\OtherSearch\\DocumentIndexTest'))]) {
        expect(testCheckPassed('phpunit', report, 0, expected(name))).toBe(false);
      }
      expect(testCheckPassed('phpunit', junit(testcase()), 1, expected(name))).toBe(false);
    }
  });

  it('rejects an ambiguous short identity even when one of the matching namespaces is skipped', () => {
    const report = junit(testcase(), testcase('Tests\\OtherSearch\\DocumentIndexTest', file, '<skipped />'));
    expect(testCheckPassed('phpunit', report, 0, expected(shortName))).toBe(false);
  });

  it('does not accept a matching class and method from a different file', () => {
    expect(testCheckPassed('phpunit', junit(testcase(undefined, 'tests/OtherTest.php')), 0, expected())).toBe(false);
    expect(testCheckPassed('phpunit', junit(testcase(undefined, 'tests/OtherTest.php')), 0, expected(shortName))).toBe(false);
  });

  it('does not shorten an explicitly qualified identity', () => {
    const anotherNamespace = `Tests\\OtherSearch\\${shortName}`;
    expect(selectedBy(testCheckCommand(cwd, def()), anotherNamespace)).toBe(false);
    expect(testCheckPassed('phpunit', junit(testcase('Tests\\OtherSearch\\DocumentIndexTest')), 0, expected())).toBe(false);
  });

  it('does not broaden a short identity to another class basename or method', () => {
    const command = testCheckCommand(cwd, def(shortName));
    expect(selectedBy(command, `Tests\\Search\\OtherDocumentIndexTest::${method}`)).toBe(false);
    expect(selectedBy(command, `${fullName}_later`)).toBe(false);
    expect(testCheckPassed('phpunit', junit(testcase('Tests\\Search\\OtherDocumentIndexTest')), 0, expected(shortName))).toBe(false);
    expect(testCheckPassed('phpunit', junit(testcase()).replace(`name="${method}"`, `name="${method}_later"`), 0, expected(shortName))).toBe(false);
  });

  it('does not let a namespace prefix cross a method or data-set boundary', () => {
    const command = testCheckCommand(cwd, def(shortName));
    for (const prefix of ['OtherTest::different_method\\', 'OtherTest::different_method with data set "folder\\']) {
      expect(selectedBy(command, `${prefix}${shortName}`)).toBe(false);
      expect(testCheckPassed('phpunit', junit(testcase(`${prefix}DocumentIndexTest`)), 0, expected(shortName))).toBe(false);
    }
    expect(testCheckPassed('phpunit', junit(testcase('Tests\\OtherTest', file, '', `different_method with data set "${fullName}"`)), 0, expected(shortName))).toBe(false);
  });

  it('keeps regex metacharacters and the PHPUnit delimiter literal in data-set names', () => {
    const testName = `${method} with data set "document.[draft]+(v2)?{1}^$|folder\\file~"`;
    const name = `DocumentIndexTest::${testName}`;
    const canonical = `Tests\\Search\\${name}`;
    const command = testCheckCommand(cwd, def(name));
    expect(selectedBy(command, canonical)).toBe(true);
    expect(selectedBy(command, canonical.replace('document.', 'documentX'))).toBe(false);
    expect(selectedBy(command, canonical.replace('[draft]', 'd'))).toBe(false);
    expect(testCheckPassed('phpunit', junit(testcase(undefined, undefined, '', testName)), 0, expected(name))).toBe(true);
    expect(testCheckPassed('phpunit', junit(testcase(undefined, undefined, '', testName.replace('document.', 'documentX'))), 0, expected(name))).toBe(false);
  });

  it('requires exact identity through its final character after XML entity decoding', () => {
    const report = junit(testcase(undefined, undefined, '', `${method}\n`));
    expect(report).toContain(`name="${method}&#10;"`);
    expect(testCheckPassed('phpunit', report, 0, expected(fullName))).toBe(false);
    expect(testCheckPassed('phpunit', report, 0, expected(shortName))).toBe(false);
  });

  it.each(['vitest', 'jest'] as const)('%s keeps its complete describe path and does not apply PHP short-name rules', framework => {
    const name = 'Document index permissions hides private documents';
    const report = JSON.stringify({ success: true, numFailedTests: 0, testResults: [{ name: join(cwd, 'tests/document.test.ts'), assertionResults: [{ fullName: name, status: 'passed' }] }] });
    expect(testCheckPassed(framework, report, 0, { cwd, file: 'tests/document.test.ts', name })).toBe(true);
    expect(testCheckPassed(framework, report, 0, { cwd, file: 'tests/document.test.ts', name: 'hides private documents' })).toBe(false);
  });

  it('Node takes the full enclosing suite path, or the title alone while no other test shares it', () => {
    const report = `<testsuites><testsuite name="Document index"><testsuite name="permissions"><testcase name="hides private documents" file="${join(cwd, 'tests/document.test.ts')}" /></testsuite></testsuite></testsuites>`;
    const base = { cwd, file: 'tests/document.test.ts' };
    expect(testCheckPassed('node', report, 0, { ...base, name: 'Document index permissions hides private documents' })).toBe(true);
    expect(testCheckPassed('node', report, 0, { ...base, name: 'hides private documents' })).toBe(true);
    const namesake = report.replace('</testsuites>', '<testsuite name="Archive"><testcase name="hides private documents"><skipped/></testcase></testsuite></testsuites>');
    expect(testCheckPassed('node', namesake, 0, { ...base, name: 'hides private documents' })).toBe(false);
    expect(testCheckPassed('node', report, 0, { ...base, name: 'permissions hides private documents' })).toBe(false);
  });
});
