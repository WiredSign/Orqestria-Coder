/** What security monitoring reads from the live servers Orqestria publishes to over SSH. */
import { isObject, sshConfiguration, type SshEnvironment, type SshInspection } from './ssh/connection.ts';
import type { DeploymentTarget } from './types.ts';

/** `environment` is null when the server did not answer or its runner predates the security facts. */
export interface ProductionServer {
  targetId: string;
  host: string;
  os: { id: string; version: string } | null;
  environment: SshEnvironment | null;
  reachable: boolean;
}

export async function productionServers(
  targets: DeploymentTarget[],
  inspect: (target: DeploymentTarget) => Promise<SshInspection | null>,
): Promise<ProductionServer[]> {
  const live = targets.filter((target) => target.provider === 'ssh_docker' && target.environment === 'live' && target.state !== 'archived');
  return Promise.all(live.map(async (target) => {
    const connection = sshConfiguration(target)['connection'];
    const host = isObject(connection) && typeof connection['host'] === 'string' ? connection['host'] : target.id;
    const inspection = await inspect(target).catch(() => null);
    return {
      targetId: target.id,
      host,
      os: inspection ? { id: inspection.os.id, version: inspection.os.version } : null,
      environment: inspection?.environment ?? null,
      reachable: inspection !== null,
    };
  }));
}
