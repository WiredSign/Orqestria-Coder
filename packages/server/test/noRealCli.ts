/**
 * No server test asks the developer's own CLIs whether they are installed and signed in
 * (`claude --version`, `codex login status`) or which models they offer (`codex debug models`,
 * `agy models`). The defaults of ProviderHealthService and of a runtime given no `providers` would,
 * so every test file gets refusing ones instead (vitest.config.ts setupFiles). ProviderHealthService
 * swallows a failed listing, so the test that reached one fails after it ends and names the CLI.
 * Pass `probeFn: fakeProbe` and `listModelsFn: fakeListModels` (test/helpers.ts), or let
 * `makeRuntime` build the providers.
 */
import { afterAll, afterEach, vi } from 'vitest';

const reached = vi.hoisted(() => [] as string[]);

vi.mock('@orqestria/providers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@orqestria/providers')>();
  const refuse = (command: string): Error => {
    reached.push(command);
    return new Error(`a test ran no ${command}: pass probeFn: fakeProbe and listModelsFn: fakeListModels (test/helpers.ts)`);
  };
  const probe: typeof actual.probe = async (adapter) => { throw refuse(`${adapter.binary} probe`); };
  const listModels: typeof actual.listModels = async (adapter) => { throw refuse(`${adapter.binary} model listing`); };
  return { ...actual, probe, listModels };
});

function failIfReached(): void {
  const commands = [...new Set(reached.splice(0))];
  if (commands.length) throw new Error(`This test reached a real CLI (${commands.join(', ')}): pass probeFn: fakeProbe and listModelsFn: fakeListModels (test/helpers.ts) to ProviderHealthService.`);
}

afterEach(failIfReached);
afterAll(failIfReached);
