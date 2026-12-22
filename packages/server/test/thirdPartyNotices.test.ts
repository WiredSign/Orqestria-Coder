import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { thirdPartyNotices } from '../../../scripts/thirdPartyNotices.ts';

it('preserves licence and notice files for installed runtime dependencies, including nested packages', () => {
  const root = mkdtempSync(join(tmpdir(), 'orq-notices-'));
  const pkg = 'node_modules/@vendor/styles';
  const nested = pkg + '/node_modules/parser';
  const packages = {
    [pkg]: { version: '1.0.0', license: 'OFL-1.1' },
    [nested]: { version: '2.0.0' },
    'node_modules/build-tool': { dev: true },
    'node_modules/optional': { optional: true },
    'node_modules/local': { link: true },
  };
  writeFileSync(join(root, 'package-lock.json'), JSON.stringify({ packages }));
  mkdirSync(join(root, nested), { recursive: true });
  writeFileSync(join(root, pkg, 'LICENSE.txt'), 'font licence');
  writeFileSync(join(root, pkg, 'NOTICE'), 'required credit');
  expect(() => thirdPartyNotices(root)).toThrow('parser');
  writeFileSync(join(root, nested, 'LICENCE.md'), 'parser licence');
  const result = thirdPartyNotices(root);
  for (const text of ['@vendor/styles@1.0.0', 'font licence', 'required credit', 'parser@2.0.0', 'parser licence']) {
    expect(result).toContain(text);
  }
  expect(result).not.toContain('build-tool');
  expect(result).not.toContain(root);
});
