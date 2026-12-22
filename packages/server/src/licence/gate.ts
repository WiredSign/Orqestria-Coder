/**
 * All executions use the same local gate. Solo allows local runs regardless of hosted service status.
 * Only a source or test runtime explicitly configured to require a key can block here.
 */
import type { ExecutionBackend } from '../execution/backend.ts';
import type { LicenceService } from './service.ts';

export function gateBackend(inner: ExecutionBackend, licence: Pick<LicenceService, 'allowsAgents'>): ExecutionBackend {
  return {
    name: inner.name,
    run: (request) => licence.allowsAgents()
      ? inner.run(request)
      : Promise.resolve({ ok: false, exitCode: null, cancelled: false, timedOut: false, quota: [], errorClass: 'licence', durationMs: 0, log: 'No valid licence key: the agent was not started.' }), // i18n-ignore: run log
  };
}
