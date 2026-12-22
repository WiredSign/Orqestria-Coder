/**
 * Every text of the app's menus, dialogs and pages comes from @orqestria/i18n, as in the UI
 * (packages/ui/test/i18nGuard.test.ts, whose scanner this uses). A line that is not user-facing
 * carries `// i18n-ignore`.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { scanSource } from '../../ui/scripts/i18nScan.ts';

const SRC = join(import.meta.dirname, '..', 'src');
const HINT = 'Move these texts to packages/i18n/messages/macshell/{en,hu,de}.json, or mark a line that is not user-facing with // i18n-ignore';

describe('no hardcoded text in the Mac app', () => {
  it('takes its text from @orqestria/i18n', () => {
    const files = readdirSync(SRC).filter((name) => name.endsWith('.ts'));
    expect(files).toContain('main.ts');
    const findings = files.flatMap((name) => scanSource(readFileSync(join(SRC, name), 'utf8')).map((f) => `packages/mac/src/${name}:${f.line}  ${f.text}`));
    expect(findings, HINT).toEqual([]);
  });
});
