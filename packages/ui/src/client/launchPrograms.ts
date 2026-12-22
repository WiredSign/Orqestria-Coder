import type { OrqestriaClient } from './api';

/** Shows where a program installed as an app is: `path` from the plan's list, or the Mac's own dialog; null when the person cancels. */
export function showProgram(client: Pick<OrqestriaClient, 'request'>, name: string, path?: string): Promise<{ path: string | null }> {
  return client.request<{ path: string | null }>('POST', '/api/launch/programs/show', { name, ...(path ? { path } : {}) });
}
