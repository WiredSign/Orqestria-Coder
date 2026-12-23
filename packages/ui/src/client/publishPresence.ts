import type { Offline } from '../../app/publish/types';
import type { OrqestriaClient } from './api';

/** Asks the host whether the target's live site is still there; one deleted there is no longer live here either. */
export async function publishPresence(client: Pick<OrqestriaClient, 'request'>, targetId: string): Promise<{ offline: Offline | null }> {
  return client.request<{ offline: Offline | null }>('POST', `/api/publish/targets/${encodeURIComponent(targetId)}/presence`, {});
}
