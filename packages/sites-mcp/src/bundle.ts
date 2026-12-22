import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rolldown } from 'rolldown';

const DIR = dirname(fileURLToPath(import.meta.url));
const outFile = join(DIR, '../dist/cli.mjs');
mkdirSync(dirname(outFile), { recursive: true });

const bundle = await rolldown({
  input: join(DIR, 'cli.ts'),
  platform: 'node',
  external: [/^node:/],
});
try {
  await bundle.write({
    file: outFile,
    format: 'esm',
    minify: false,
  });
  const placeholder = /const BUILD_ID = (["'])__ORQ_SITES_BUILD__\1/;
  const code = readFileSync(outFile, 'utf8');
  if (!placeholder.test(code)) throw new Error('Build id placeholder missing from the bundle.');
  const buildId = createHash('sha256').update(code).digest('hex').slice(0, 12);
  writeFileSync(outFile, code.replace(placeholder, `const BUILD_ID = "${buildId}"`), 'utf8');
  chmodSync(outFile, 0o755);
} finally {
  await bundle.close();
}
