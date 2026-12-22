import { expect, it } from 'vitest';
import { SshSetup } from '../../src/publish/ssh/setup.ts';
import { generateSshKey } from '../../src/publish/ssh/keys.ts';
import { sshPrincipal } from '../../src/publish/ssh/connection.ts';
import type { PublishCore } from '../../src/publish/service/core.ts';
import type { SshTransport } from '../../src/publish/ssh/transport.ts';

it('offers the fixed installer to upgrade a connected old runner without changing deployment readiness', () => {
  const key = generateSshKey('target');
  const target = { id: 'target', projectId: 'project', provider: 'ssh_docker', state: 'ready', configuration: { ssh: {
    connection: { host: 'example.test', port: 22, username: sshPrincipal('target'), targetId: 'target', keyRef: 'file:fixture', fingerprint: 'SHA256:' + 'a'.repeat(43) },
    publicKey: key.publicKey, ready: true, policyConfirmed: true, check: { state: 'ready', checkedAt: null }, inspection: { runnerVersion: '1' },
  } } };
  const core = { store: { target: () => target, latestRun: () => null } } as unknown as PublishCore;
  const setup = new SshSetup(core, {} as SshTransport, async () => false);
  const view = setup.view('target');
  expect(view.stage).toBe('ready');
  expect(view.guide?.steps).toHaveLength(1);
  expect(view.guide?.steps[0]).toMatchObject({ id: 'access', command: expect.stringContaining('ORQESTRIA_RUNNER_BASE64') });
  target.configuration.ssh.inspection.runnerVersion = '2';
  expect(setup.view('target').guide).toBeNull();
});
