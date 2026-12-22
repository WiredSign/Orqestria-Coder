#!/usr/bin/env node
// Orqestria — https://orqestria.com/ | AGPL-3.0-only. See LICENSING.md for section 7 terms.
// Plain JavaScript on purpose: it must run on any Node version to explain the requirement.
const major = Number(process.versions.node.split('.')[0]);
if (major < 24) {
  console.error(`Orqestria needs Node.js 24 or newer (found ${process.version}): it uses the built-in SQLite module and runs TypeScript directly.`);
  process.exit(1);
}
process.removeAllListeners('warning');
process.on('warning', (warning) => {
  if (warning.name !== 'ExperimentalWarning') console.warn(warning);
});
// A release ships the runtime bundled beside this file (scripts/bundle.ts); a checkout runs the source.
const { existsSync } = await import('node:fs');
const bundled = new URL('../runtime/orqestria.mjs', import.meta.url);
await import(existsSync(bundled) ? bundled.href : '../packages/server/src/cli.ts');
