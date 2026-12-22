import { expect, it } from 'vitest';
import { parseSshInspection } from '../../../src/publish/ssh/connection.ts';

const base = {
  authenticated: true, runnerVersion: '1', targetId: 't1', os: { id: 'ubuntu', version: '24.04', supported: true },
  docker: true, compose: true, freeBytes: 10, ports: { http: true, https: true }, activeRelease: null, previousRelease: null, ready: false,
};

it('keeps the security facts of the server and drops anything malformed', () => {
  const parsed = parseSshInspection({ ...base, environment: {
    kernel: '6.8.0-45-generic', rebootRequired: true,
    securityUpdates: [{ name: 'libssl3', version: '3.0.13-0ubuntu3.4' }, { name: 42 }],
    runtimes: { php: '8.3.4', node: 'latest; rm -rf /', ruby: '3.3.0' },
  } }, 't1');
  expect(parsed?.environment).toEqual({
    kernel: '6.8.0-45-generic', rebootRequired: true,
    securityUpdates: [{ name: 'libssl3', version: '3.0.13-0ubuntu3.4' }],
    runtimes: { php: '8.3.4' },
  });
  // A runner from before these facts answers without them; apt that could not be read is null, not "no updates".
  expect(parseSshInspection(base, 't1')?.environment).toBeUndefined();
  expect(parseSshInspection({ ...base, environment: { kernel: null, rebootRequired: false, securityUpdates: null, runtimes: {} } }, 't1')?.environment)
    .toEqual({ kernel: null, rebootRequired: false, securityUpdates: null, runtimes: {} });
});
