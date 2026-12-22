/** Vitest globalSetup for the packages that import @orqestria/i18n: tests always see the current catalogs. */
import { ensureMessages } from './build.ts';

export default async function setup(): Promise<void> {
  // Compiles only when a catalog, the compiler or the build scripts changed since the last compile.
  await ensureMessages();
}
