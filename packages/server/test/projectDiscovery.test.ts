import { describe, expect, it, vi } from 'vitest';
import type { StoredEvent } from '../src/events.ts';
import { watchProjectDiscovery, type DiscoveryDeps } from '../src/projectDiscovery.ts';

/** A registration event as ProjectRegistry appends it. */
const registered = (projectId: string, existing: boolean): StoredEvent => ({
  id: 1, projectId, projectSeq: 1, type: 'project.registered', actor: 'person', createdAt: '2026-12-13T00:00:00Z',
  payload: { name: 'Shop', repoPath: '/tmp/shop', defaultBranch: 'main', ...(existing ? { existing: true } : {}) },
} as unknown as StoredEvent);

function fixture(options: { stored?: boolean; items?: number; open?: number } = {}) {
  let listener: ((event: StoredEvent) => void) | null = null;
  const deps: DiscoveryDeps = {
    events: { subscribe: (fn) => { listener = fn; return () => { listener = null; }; } },
    scanNow: vi.fn(async () => options.stored ?? true),
    startTask: vi.fn(),
    planParts: () => options.items ?? 0,
    openProposals: () => options.open ?? 0,
    compose: vi.fn(),
  };
  const stop = watchProjectDiscovery(deps);
  return { deps, stop, emit: (event: StoredEvent) => listener?.(event) };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('getting to know a project that came with its own code', () => {
  it('gives the lead its task, writes the overview and proposes a plan for an empty Roadmap', async () => {
    const { deps, emit } = fixture();
    emit(registered('p1', true));
    await settle();
    expect(deps.startTask).toHaveBeenCalledWith('p1');
    expect(deps.scanNow).toHaveBeenCalledWith('p1', 'en');
    expect(deps.compose).toHaveBeenCalledWith('p1');
  });

  it('proposes no plan when the Roadmap has parts or a proposal waits, or no overview was written', async () => {
    for (const options of [{ items: 2 }, { open: 1 }, { stored: false }]) {
      const { deps, emit } = fixture(options);
      emit(registered('p1', true));
      await settle();
      expect(deps.startTask).toHaveBeenCalledWith('p1');
      expect(deps.compose).not.toHaveBeenCalled();
    }
  });

  it('leaves a project Orqestria made empty alone, and stops listening when stopped', async () => {
    const { deps, emit, stop } = fixture();
    emit(registered('p1', false));
    stop();
    emit(registered('p2', true));
    await settle();
    expect(deps.startTask).not.toHaveBeenCalled();
    expect(deps.scanNow).not.toHaveBeenCalled();
  });

  it('keeps the plan when the lead task cannot start, and never throws into the event delivery', async () => {
    const { deps, emit } = fixture();
    vi.mocked(deps.startTask).mockImplementation(() => { throw new Error('archived'); });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() => emit(registered('p1', true))).not.toThrow();
    await settle();
    expect(deps.compose).toHaveBeenCalledWith('p1');
  });
});
