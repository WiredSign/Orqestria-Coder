import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'happy-dom',
    // Messages come from @orqestria/i18n: compile the catalogs before the tests run.
    globalSetup: ['../i18n/src/vitestSetup.ts'],
  },
});
