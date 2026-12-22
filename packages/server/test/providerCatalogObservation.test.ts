import { describe, expect, it } from 'vitest';
import type { ModelList } from '@orqestria/providers';
import { ProviderHealthService } from '../src/providerHealth.ts';
const fakeProbe: ConstructorParameters<typeof ProviderHealthService>[0]['probeFn'] = async adapter => ({
  provider: adapter.id, installed: true, auth: { state: 'logged_in', source: 'test' },
});

describe('review wake-up catalog provenance', () => {
  it('keeps a synchronously failed catalog probe as fallback evidence', async () => {
    const service = new ProviderHealthService({ cwd: process.cwd(), probeFn: fakeProbe!,
      listModelsFn: () => { throw new Error('test probe refused'); } });
    expect(await service.models('codex')).toMatchObject({ source: 'fallback' });
    expect(service.cachedModels('codex')).toMatchObject({ source: 'fallback' });
  });

  it('does not announce an older in-flight listing that a post-login listing has superseded', async () => {
    let first!: (value: ModelList) => void, second!: (value: ModelList) => void;
    let started!: () => void;
    const secondStarted = new Promise<void>(resolve => { started = resolve; });
    let calls = 0;
    const service = new ProviderHealthService({ cwd: process.cwd(), probeFn: fakeProbe!,
      listModelsFn: async () => new Promise<ModelList>(resolve => {
        if (++calls === 1) first = resolve;
        else { second = resolve; started(); }
      }),
    });
    const seen: string[][] = [];
    service.onModels(catalog => seen.push(catalog.models));
    const original = service.models('codex');
    // Sign-in completed while the previous account's listing was still running.
    await service.probeOne('codex');
    first({ provider: 'codex', source: 'live', models: ['old-account-model'] });
    await original;
    await secondStarted;
    expect(service.cachedModels('codex')).toBeNull();
    expect(seen).toEqual([]);
    second({ provider: 'codex', source: 'live', models: ['current-account-model'] });
    await service.models('codex');
    expect(seen).toEqual([['current-account-model']]);
    expect(service.cachedModels('codex')!.models).toEqual(['current-account-model']);
  });
});
