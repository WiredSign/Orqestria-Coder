import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // build.test.ts runs the real compiler against the real src/paraglide while locale.test.ts compiles it too.
    fileParallelism: false,
  },
});
