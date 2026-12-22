import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ModelSuccessorService, type ModelSuccessorDeps } from '../src/modelSuccessors.ts';

const catalog = (models: string[], source: 'live' | 'fallback' = 'live', provider = 'codex') => ({ provider, models, source, checkedAt: '2026-12-20T00:00:00Z' }) as never;

function setup(answer: string | null, over: Partial<ModelSuccessorDeps> = {}) {
  const deps = {
    stateFile: join(mkdtempSync(join(tmpdir(), 'successors-')), 'state.json'),
    named: () => ['astra', 'gpt-6-sol', 'astra-high'],
    ask: vi.fn(async (): Promise<string | null> => answer),
    apply: vi.fn(),
    notify: vi.fn(),
    now: () => 1_000_000,
    ...over,
  };
  return { deps: { ...deps, ask: vi.mocked(deps.ask) }, service: new ModelSuccessorService(deps) };
}

describe('ModelSuccessorService', () => {
  it('asks the CLI once for the successor of a family it stopped listing, keeps it and tells the person', async () => {
    const { deps, service } = setup('It is this one:\n{"successor":"vega"}');
    await Promise.all([service.observe(catalog(['gpt-7-vega', 'gpt-7-luna'])), service.observe(catalog(['gpt-7-vega', 'gpt-7-luna']))]);
    await service.observe(catalog(['gpt-7-vega', 'gpt-7-luna']));
    expect(deps.ask).toHaveBeenCalledTimes(1);
    expect(deps.apply).toHaveBeenLastCalledWith('codex', { astra: 'vega' });
    expect(deps.notify).toHaveBeenCalledExactlyOnceWith('codex', 'astra', 'vega');

    const again = setup(null, { stateFile: deps.stateFile });
    expect(again.deps.apply).toHaveBeenCalledWith('codex', { astra: 'vega' });
    await again.service.observe(catalog(['gpt-7-vega', 'gpt-7-luna']));
    expect(again.deps.ask).not.toHaveBeenCalled();
  });

  it('asks again when the successor is retired too', async () => {
    const { deps, service } = setup('{"successor":"vega"}');
    await service.observe(catalog(['gpt-7-vega', 'gpt-7-luna']));
    deps.ask.mockResolvedValue('{"successor":"lyra"}');
    await service.observe(catalog(['gpt-8-lyra']));
    expect(deps.apply).toHaveBeenLastCalledWith('codex', { astra: 'lyra' });
  });

  it('asks nothing while the family is listed, on a list that is not live, or for an exact version', async () => {
    const { deps, service } = setup('{"successor":"luna"}');
    await service.observe(catalog(['gpt-6-astra', 'gpt-6-luna']));
    await service.observe(catalog(['gpt-6-luna'], 'fallback'));
    await service.observe(catalog([]));
    expect(deps.ask).not.toHaveBeenCalled();
    const exact = setup('{"successor":"luna"}', { named: () => ['gpt-6-astra', 'gemini-4-argon-high'] });
    await exact.service.observe(catalog(['gpt-6-luna']));
    expect(exact.deps.ask).not.toHaveBeenCalled();
  });

  it('takes no answer that the list does not show, and asks again only later', async () => {
    let now = 1_000_000;
    const { deps, service } = setup('{"successor":"invented"}', { now: () => now });
    await service.observe(catalog(['gpt-7-vega']));
    await service.observe(catalog(['gpt-7-vega']));
    expect(deps.ask).toHaveBeenCalledTimes(1);
    expect(deps.notify).not.toHaveBeenCalled();
    now += 7 * 60 * 60_000;
    await service.observe(catalog(['gpt-7-vega']));
    expect(deps.ask).toHaveBeenCalledTimes(2);
  });
});
