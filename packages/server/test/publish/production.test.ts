import { expect, it } from 'vitest';
import { productionServers } from '../../src/publish/production.ts';
import type { DeploymentTarget } from '../../src/publish/types.ts';

const target = (id: string, patch: Partial<DeploymentTarget>): DeploymentTarget => ({
  id, projectId: 'p1', environment: 'live', component: 'app', provider: 'ssh_docker', state: 'ready', accountRef: null, remoteResourceId: null,
  region: null, configuration: { ssh: { connection: { host: `${id}.example.com`, port: 22, username: 'oq-x', fingerprint: 'SHA256:x', keyRef: 'k', targetId: id } } },
  secretRefs: {}, capabilitySnapshot: null, wizard: {} as DeploymentTarget['wizard'], analysisId: null, createdAt: '', updatedAt: '', ...patch,
});

it('asks only the live SSH servers and reports one that does not answer as unreachable', async () => {
  const targets = [
    target('live1', {}),
    target('test1', { environment: 'test' }),
    target('vercel1', { provider: 'vercel' }),
    target('down', {}),
  ];
  const asked: string[] = [];
  const servers = await productionServers(targets, async (t) => {
    asked.push(t.id);
    if (t.id === 'down') throw new Error('timeout');
    return {
      authenticated: true, runnerVersion: '1', targetId: t.id, os: { id: 'ubuntu', version: '22.04', supported: true }, docker: true, compose: true,
      freeBytes: 1, ports: { http: true, https: true }, activeRelease: null, previousRelease: null, ready: true,
      environment: { kernel: '5.15', rebootRequired: false, securityUpdates: [], runtimes: { php: '8.1.27' } },
    };
  });
  expect(asked).toEqual(['live1', 'down']);
  expect(servers).toEqual([
    { targetId: 'live1', host: 'live1.example.com', os: { id: 'ubuntu', version: '22.04' }, environment: { kernel: '5.15', rebootRequired: false, securityUpdates: [], runtimes: { php: '8.1.27' } }, reachable: true },
    { targetId: 'down', host: 'down.example.com', os: null, environment: null, reachable: false },
  ]);
});
