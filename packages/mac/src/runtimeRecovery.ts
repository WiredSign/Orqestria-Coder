/** Coordinates recovery of the desktop's local runtime without replacing the loaded page. */
export interface RuntimeRecoveryOptions {
  isHealthy(): Promise<boolean>;
  isPortFree(): Promise<boolean>;
  hasOwnedRuntime(): boolean;
  stopOwned(): Promise<void>;
  startOwned(): Promise<void>;
  isQuitting(): boolean;
  now?: () => number;
  delay?: () => Promise<void>;
  /** The shell's log: why a runtime was stopped. */
  log?: (line: string) => void;
}

const MAX_STARTS = 2;
const STABLE_MS = 60_000;
// A runtime stopped by a busy machine must not leave the app dead until it is reopened.
const RETRY_AFTER_MS = 300_000;
/**
 * Its own runtime that still runs but does not answer is busy (a long synchronous step, a loaded machine), not dead:
 * stopping it kills every agent run in it. It is stopped only after this long without an answer.
 */
const BUSY_GRACE_MS = 120_000;
/**
 * The shell checks every 10 s while it is awake. Checks further apart than this mean the machine slept (or the shell
 * itself was suspended): wall-clock time counts sleep, so the silence starts over and the grace stays awake time.
 * The rule needs no sleep-aware clock; `performance.now()` is not used because whether it pauses in sleep differs by OS.
 */
const MAX_CHECK_GAP_MS = 60_000;

export function createRuntimeRecovery(o: RuntimeRecoveryOptions): () => Promise<boolean> {
  const now = o.now ?? Date.now;
  const delay = o.delay ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 500)));
  let pending: Promise<boolean> | null = null;
  let starts = 0;
  let healthySince: number | null = null;
  let lastStart: number | null = null;
  let silentSince: number | null = null;
  let lastSilentCheck: number | null = null;

  async function healthy(): Promise<boolean> {
    if (o.isQuitting()) return false;
    const ok = await o.isHealthy().catch(() => false);
    if (o.isQuitting()) return false;
    if (!ok) healthySince = null;
    else {
      silentSince = null;
      healthySince ??= now();
      // A successful start alone must not refill the budget of a crashing runtime.
      if (now() - healthySince >= STABLE_MS) starts = 0;
    }
    return ok;
  }

  async function run(): Promise<boolean> {
    if (await healthy()) return true;
    if (starts >= MAX_STARTS && lastStart !== null && now() - lastStart >= RETRY_AFTER_MS) starts = 0;
    if (o.isQuitting()) return false;
    // An overloaded process or a brief disconnect gets another chance before it is stopped.
    await delay();
    if (await healthy()) return true;
    if (o.isQuitting() || starts >= MAX_STARTS) return false;
    if (o.hasOwnedRuntime()) {
      const checked = now();
      if (silentSince === null || lastSilentCheck === null || checked - lastSilentCheck > MAX_CHECK_GAP_MS) silentSince = checked;
      lastSilentCheck = checked;
      const silent = checked - silentSince;
      if (silent < BUSY_GRACE_MS) return false;
      o.log?.(`the runtime is running but has not answered for ${Math.round(silent / 1000)} s: stopping it`); // i18n-ignore: the log
      silentSince = null;
      await o.stopOwned();
    }

    while (!o.isQuitting() && starts < MAX_STARTS) {
      if (await healthy()) return true;
      if (o.isQuitting() || !(await o.isPortFree()) || o.isQuitting()) return false;
      starts++;
      lastStart = now();
      try {
        await o.startOwned();
      } catch {
        // The caller keeps the runtime output; failure consumes this outage's bounded budget.
      }
      if (await healthy()) return true;
      if (o.hasOwnedRuntime()) await o.stopOwned();
      if (o.isQuitting() || starts >= MAX_STARTS) return false;
      await delay();
    }
    return false;
  }

  return () => {
    pending ??= run().catch(() => false).finally(() => { pending = null; });
    return pending;
  };
}
