/**
 * Lists hardcoded user-facing text in the given UI files (the check test/i18nGuard.test.ts runs on
 * all of them): node packages/ui/scripts/i18nScanCli.ts app/team.ts app/index.html
 */
import { readFileSync } from 'node:fs';
import { scanHtml, scanSource } from './i18nScan.ts';

let count = 0;
for (const file of process.argv.slice(2)) {
  const text = readFileSync(file, 'utf8');
  for (const finding of file.endsWith('.html') ? scanHtml(text) : scanSource(text)) {
    console.log(`${file}:${finding.line}  ${finding.text}`);
    count++;
  }
}
if (count) console.log(`\n${count} hardcoded text(s): move them to packages/i18n/messages (en, hu, de), or mark a line that is not user-facing with // i18n-ignore`);
process.exit(count ? 1 : 0);
