import { describe, expect, it } from 'vitest';
import { declaredRuntimes, environmentIssues, environmentText, type EolData } from '../src/securityEnvironment.ts';
import { withLocale } from '../src/locale.ts';
import type { ProductionServer } from '../src/publish/production.ts';

const EOL: EolData = {
  php: [
    { cycle: '8.4', eol: '2028-12-31', latest: '8.4.14' },
    { cycle: '8.3', eol: '2027-12-31', latest: '8.3.27' },
    { cycle: '8.1', eol: '2025-12-31', latest: '8.1.33' },
  ],
  ubuntu: [{ cycle: '24.04', eol: '2029-04-25' }, { cycle: '20.04', eol: '2025-05-29' }],
  debian: [{ cycle: '12', eol: '2028-06-10' }],
};
const server = (patch: Partial<ProductionServer> = {}): ProductionServer => ({
  targetId: 't1', host: 'shop.example.com', os: { id: 'ubuntu', version: '24.04' }, reachable: true,
  environment: { kernel: '6.8.0-45-generic', rebootRequired: false, securityUpdates: [], runtimes: {} }, ...patch,
});

describe('production environment', () => {
  it('reads the runtime versions the code declares', () => {
    expect(declaredRuntimes([
      { path: 'composer.json', content: JSON.stringify({ require: { php: '^8.2', 'laravel/framework': '^11.0' } }) },
      { path: 'docker/Dockerfile', content: 'FROM node:20.11-alpine AS assets\nRUN npm ci\nFROM --platform=linux/amd64 docker.io/library/php:8.3-fpm-alpine\n' },
      { path: '.nvmrc', content: 'v20.11.1\n' },
      { path: '.php-version', content: 'lts\n' },
      { path: 'package.json', content: JSON.stringify({ engines: { node: '>=20' } }) },
    ])).toEqual([
      { runtime: 'php', version: '^8.2', exact: false, sourceFile: 'composer.json' },
      { runtime: 'node', version: '20.11', exact: true, sourceFile: 'docker/Dockerfile' },
      { runtime: 'php', version: '8.3', exact: true, sourceFile: 'docker/Dockerfile' },
      { runtime: 'node', version: '20.11.1', exact: true, sourceFile: '.nvmrc' },
      { runtime: 'node', version: '>=20', exact: false, sourceFile: 'package.json' },
    ]);
  });

  it('flags an ended or outdated runtime on the server and a server that differs from the code', () => {
    const issues = environmentIssues({
      declared: [{ runtime: 'php', version: '^8.2', exact: false, sourceFile: 'composer.json' }],
      servers: [server({ environment: { kernel: null, rebootRequired: false, securityUpdates: [], runtimes: { php: '8.1.27' } } })],
      eol: EOL, today: '2026-10-29',
    });
    expect(issues.map((i) => [i.kind, i.advisoryId, i.packageName, i.installedVersion, i.fixedVersion, i.severity])).toEqual([
      ['runtime_eol', 'eol:php:8.1@shop.example.com', 'php', '8.1.27', '8.4.14', 'high'],
      ['drift', 'drift:php@shop.example.com', 'php', '8.1.27', '^8.2', 'medium'],
    ]);

    const patch = environmentIssues({
      declared: [{ runtime: 'php', version: '8.3', exact: true, sourceFile: 'Dockerfile' }],
      servers: [server({ environment: { kernel: null, rebootRequired: false, securityUpdates: [], runtimes: { php: '8.3.4' } } })],
      eol: EOL, today: '2026-10-29',
    });
    expect(patch.map((i) => [i.kind, i.installedVersion, i.fixedVersion])).toEqual([['runtime_patch', '8.3.4', '8.3.27']]);
  });

  it('flags an ended Linux release, waiting security updates and a pending restart', () => {
    const issues = environmentIssues({
      declared: [],
      servers: [server({
        os: { id: 'ubuntu', version: '20.04' },
        environment: { kernel: '5.4.0-1', rebootRequired: true, securityUpdates: [{ name: 'libssl1.1', version: '1.1.1f-1ubuntu2.24' }, { name: 'curl', version: '7.68.0-1ubuntu2.25' }], runtimes: {} },
      })],
      eol: EOL, today: '2026-10-29',
    });
    expect(issues.map((i) => [i.kind, i.advisoryId, i.packageName, i.installedVersion, i.severity])).toEqual([
      ['os_eol', 'eol:ubuntu:20.04@shop.example.com', 'ubuntu', '20.04', 'high'],
      ['os_updates', 'updates@shop.example.com', 'ubuntu', '20.04', 'medium'],
      ['os_reboot', 'reboot@shop.example.com', 'linux', '5.4.0-1', 'low'],
    ]);
    expect(environmentText(issues[1]!.message).summary).toContain('libssl1.1');
    // The text follows the reader's language, not the language of the scan.
    expect(withLocale('hu', () => environmentText(issues[0]!.message).title)).toBe('A(z) Ubuntu 20.04 már nem kap biztonsági javítást');
  });

  it('checks the declared version when no server tells what runs, and says nothing without end-of-life data', () => {
    const declared = [{ runtime: 'php' as const, version: '8.1', exact: true, sourceFile: 'Dockerfile' }];
    expect(environmentIssues({ declared, servers: [], eol: EOL, today: '2026-10-29' }).map((i) => [i.kind, i.advisoryId, i.installedVersion]))
      .toEqual([['runtime_eol', 'eol:php:8.1', '8.1']]);
    expect(environmentIssues({ declared, servers: [], eol: {}, today: '2026-10-29' })).toEqual([]);
  });
});
