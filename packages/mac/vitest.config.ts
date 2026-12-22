import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // The shell's texts come from @orqestria/i18n: compile the catalogs before the tests run.
    globalSetup: ['../i18n/src/vitestSetup.ts'],
  },
});
