/**
 * The Mac stays awake while agents run, so an overnight autonomous run is not paused by idle sleep.
 * The screen may still turn off. Tasks waiting for a person do not hold the lock, and it is released
 * the moment nothing runs (or the runtime cannot be reached).
 */
export interface PowerBlocker {
  start(type: 'prevent-app-suspension'): number;
  stop(id: number): void;
  isStarted(id: number): boolean;
}

export function createKeepAwake(blocker: PowerBlocker) {
  let id: number | null = null;
  const release = () => {
    if (id !== null && blocker.isStarted(id)) blocker.stop(id);
    id = null;
  };
  return {
    update(running: number, remoteKeepAwake = false): void {
      if (running <= 0 && !remoteKeepAwake) return release();
      if (id === null || !blocker.isStarted(id)) id = blocker.start('prevent-app-suspension');
    },
    dispose: release,
  };
}
