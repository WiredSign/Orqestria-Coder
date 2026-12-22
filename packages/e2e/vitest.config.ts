import { defineConfig } from 'vitest/config';

export default defineConfig(({ mode }) => ({
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 120_000,
    hookTimeout: 180_000,
    fileParallelism: false,
    // node:sqlite prints an ExperimentalWarning in every test worker. This replaces a
    // NODE_OPTIONS=… prefix on the npm scripts, which cmd.exe cannot run.
    execArgv: ['--disable-warning=ExperimentalWarning'],
    // `vitest --mode baseline` (npm run update-baseline) rewrites the visual baselines, in place of
    // an UPDATE_BASELINE=1 prefix for the same reason.
    env: mode === 'baseline' ? { UPDATE_BASELINE: '1' } : {},
  },
}));
