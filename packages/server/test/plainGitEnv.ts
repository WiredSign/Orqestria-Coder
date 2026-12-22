/**
 * Every server test sees plain Git, whatever shell started the suite. A terminal may pass its own
 * Git settings down through the environment (Claude's desktop terminal sets
 * `GIT_CONFIG_PARAMETERS='safe.bareRepository=explicit' 'core.fsmonitor='`), and the tests that
 * make a bare remote or check that a repository's own programs run for unpinned Git then fail
 * there and pass elsewhere (vitest.config.ts setupFiles). Tests that need such settings pass them.
 */
for (const key of Object.keys(process.env)) {
  if (key.toUpperCase() === 'GIT_CONFIG_PARAMETERS' || /^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/i.test(key)) delete process.env[key]; // keyword-ok: environment variable names
}
