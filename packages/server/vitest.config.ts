import { defineConfig } from 'vitest/config';

/**
 * Whole-workflow fixtures create many Git processes and durable SQLite commits. WAL/FULL,
 * including macOS fullfsync, makes large catalog/team fixtures exceed 20 seconds on a loaded
 * host. Keep production durability in tests and allow the same 60-second harness limit on
 * every platform. Product deadlines and tests' explicit timing assertions remain independent.
 */
const timeout = 60_000;

export default defineConfig({
  test: {
    // Bound concurrent Git/process and durable-write load; tests exercise races explicitly.
    maxWorkers: 4,
    // The runtime's messages come from @orqestria/i18n: compile the catalogs before the tests run.
    globalSetup: ['../i18n/src/vitestSetup.ts'],
    // No test starts the developer's real CLIs to probe them or list their models.
    // ...and Git as it is, without settings the starting shell passes down (test/plainGitEnv.ts).
    setupFiles: ['test/noRealCli.ts', 'test/plainGitEnv.ts'],
    // node:sqlite prints an ExperimentalWarning in every test worker. This replaces a
    // NODE_OPTIONS=… prefix on the `test` script, which cmd.exe cannot run.
    execArgv: ['--disable-warning=ExperimentalWarning'],
    testTimeout: timeout,
    hookTimeout: timeout,
  },
});
