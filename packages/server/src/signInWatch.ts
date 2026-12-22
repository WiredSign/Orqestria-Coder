/**
 * A CLI's saved login can end for good on a known date (Claude's refresh token lives about four weeks), after which
 * only a sign-in in the browser brings it back and every agent on it stops. The sign-in check reports that date
 * (ProbeResult.auth.endsAt); this watch tells the person once, three days ahead, so they sign in before work stops.
 */
import type { ProviderId } from '@orqestria/providers';
import type { NoticeService } from './notices.ts';
import type { ProviderHealth } from './providerHealth.ts';

const AHEAD_MS = 3 * 86_400_000;
const INTERVAL_MS = 60 * 60_000;

export interface SignInWatchDeps {
  health: () => Promise<ProviderHealth[]>;
  notices: Pick<NoticeService, 'notify'>;
  now?: () => number;
  intervalMs?: number;
}

export class SignInWatch {
  private timer: NodeJS.Timeout | null = null;
  private readonly d: SignInWatchDeps;

  constructor(deps: SignInWatchDeps) {
    this.d = deps;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.look(), this.d.intervalMs ?? INTERVAL_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One look; NoticeService tells each login end once, across restarts. Never throws. */
  async look(): Promise<void> {
    try {
      const now = (this.d.now ?? Date.now)();
      for (const health of await this.d.health()) {
        const endsAt = health.auth.endsAt;
        const left = endsAt ? Date.parse(endsAt) - now : NaN;
        if (!(left > 0 && left <= AHEAD_MS)) continue;
        const provider = health.provider as ProviderId;
        this.d.notices.notify({ type: 'sign_in_ending', provider, endsAt: endsAt!, subject: { kind: 'cli', projectId: null, provider, title: '' } });
      }
    } catch { /* The next look tries again. */ }
  }
}
