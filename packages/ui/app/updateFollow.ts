/**
 * Keeps the page's update state close to the runtime's (packages/server/src/updates.ts): every
 * 15 seconds until the runtime has looked once, which it does 10 s after it starts, then every 15
 * minutes. A runtime that cannot answer (restarting) is asked again soon.
 */
import type { UpdateState } from '../src/client/api';

export const FOLLOW_SOON_MS = 15_000;
export const FOLLOW_EVERY_MS = 15 * 60_000;

export function followUpdates(o: { load: () => Promise<UpdateState>; apply: (state: UpdateState) => void; soonMs?: number; everyMs?: number }): () => void {
  const soon = o.soonMs ?? FOLLOW_SOON_MS;
  const every = o.everyMs ?? FOLLOW_EVERY_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const tick = async () => {
    let next = soon;
    try {
      const state = await o.load();
      if (stopped) return;
      o.apply(state);
      next = state.enabled && state.checkedAt === null ? soon : every;
    } catch {
      // Keep what the page shows; ask again soon.
    }
    if (!stopped) timer = setTimeout(() => void tick(), next);
  };
  void tick();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
