import { describe, expect, it } from 'vitest';
import { extractAppTopology, topologySurface } from '../src/appTopology.ts';
import { parseProjectComponents } from '../src/security.ts';

const manifest = (path: string, dependencies: Record<string, string>) => ({ path, content: JSON.stringify({ dependencies }) });
const files = [
  { path: 'compose.yaml', content: `services:
  api:
    build: ./apps/api
    ports: ['8080:80']
    depends_on: [primary, cache]
    environment:
      PASSWORD: never-store-this
  worker:
    build: ./apps/api
    command: php artisan queue:work
    depends_on:
      primary: {condition: service_healthy}
  primary:
    image: postgres:16
  analytics:
    image: postgres:17
    ports: ['127.0.0.1:5433:5432']
  cache:
    image: redis:7
` },
  manifest('apps/api/package.json', { express: '4.0.0', pg: '8.0.0' }),
  manifest('apps/web/package.json', { react: '19.0.0' }),
];
const surface = (topology = extractAppTopology(files, parseProjectComponents), findings: any[] = []) => topologySurface({ projectId: 'p', projectName: 'App', topology, findings });

describe('application topology', () => {
  it('keeps Compose service instances and monorepo layers separate with declared dependencies', () => {
    const t = extractAppTopology(files, parseProjectComponents);
    const s = surface(t);
    expect(s.nodes.filter(n => !n.parentId).map(n => n.name)).toEqual(expect.arrayContaining(['api', 'worker', 'primary', 'analytics', 'cache', 'apps/web']));
    const api = s.nodes.find(n => n.name === 'api')!;
    const worker = s.nodes.find(n => n.name === 'worker')!;
    expect(worker.kind).toBe('worker');
    expect(s.nodes.filter(n => n.parentId === api.id).map(n => n.kind)).toEqual(expect.arrayContaining(['backend', 'database']));
    expect(api.exposure).toBe('host');
    expect(s.nodes.find(n => n.name === 'analytics')?.exposure).toBe('local');
    expect(s.nodes.find(n => n.name === 'primary')?.exposure).toBe('unknown');
    const dependency = s.edges.find(e => e.from === api.id)!;
    expect(dependency).toMatchObject({ kind: 'dependency', evidence: 'declared', source: 'compose.yaml' });
    expect(s.nodes.some(n => n.kind === 'internet')).toBe(false);
    expect(JSON.stringify(t)).not.toContain('never-store-this');
  });

  it('assigns vulnerabilities by service inventory, ecosystem and version, including shared builds', () => {
    const t = extractAppTopology([...files, manifest('apps/other/package.json', { express: '5.0.0' })], parseProjectComponents);
    const s = surface(t, [
      { id: 'v', packageName: 'express', ecosystem: 'npm', installedVersion: '4.0.0', severity: 'high', status: 'open' },
      { id: 'unknown', packageName: 'express', ecosystem: 'pypi', installedVersion: '4.0.0', severity: 'high', status: 'open' },
      { id: 'closed', packageName: 'express', ecosystem: 'npm', installedVersion: '4.0.0', severity: 'critical', status: 'resolved' },
    ]);
    const affected = s.nodes.filter(n => n.findingIds.includes('v'));
    expect(affected).toHaveLength(2);
    expect(affected.every(n => n.parentId)).toBe(true);
    expect(s.nodes.find(n => n.id === 'unassigned')?.findingIds).toEqual(['unknown']);
    expect(s.nodes.some(n => n.findingIds.includes('closed'))).toBe(false);
  });

  it('keeps isolated monorepo packages and does not invent service calls or hosting from SDKs', () => {
    const t = extractAppTopology([manifest('apps/a/package.json', { express: '4.0.0', '@aws-sdk/client-s3': '3.0.0' }), manifest('apps/b/package.json', { express: '4.0.0' })], parseProjectComponents);
    const s = surface(t);
    expect(s.nodes.filter(n => !n.parentId)).toHaveLength(2);
    expect(s.edges.every(e => e.evidence === 'inferred')).toBe(true);
    expect(s.edges.some(e => e.kind === 'hosts')).toBe(false);
    expect(s.nodes.every(n => n.exposure === 'unknown')).toBe(true);
  });

  it('bounds YAML aliases, reports malformed and unsupported configuration without exposing contents', () => {
    const t = extractAppTopology([
      { path: 'compose.yaml', content: 'services: [bad' },
      { path: 'deploy/compose.yml', content: 'include: secret-file.yml\nservices:\n  api:\n    extends: secret-file.yml\n    image: app\n    network_mode: host\n' },
    ], parseProjectComponents);
    expect(t.issues.length).toBeGreaterThan(0);
    expect(JSON.stringify(t)).not.toContain('secret-file');
    expect(surface(t).nodes.every(n => n.exposure === 'unknown')).toBe(true);
    const aliases = extractAppTopology([{ path: 'compose.yaml', content: 'x: &x {image: redis}\nservices: {one: *x, two: *x}' }], parseProjectComponents);
    expect(surface(aliases).nodes.filter(n => !n.parentId)).toHaveLength(2);
  });

  it('does not merge different Compose configurations or escape build contexts', () => {
    const t = extractAppTopology([
      { path: 'compose.yaml', content: 'services: {api: {build: ../outside}}' },
      { path: 'deploy/compose.yaml', content: 'services: {api: {image: nginx}}' },
    ], parseProjectComponents);
    expect(new Set(t.nodes.map(n => n.id)).size).toBe(t.nodes.length);
    expect(t.nodes.filter(n => !n.parentId)).toHaveLength(2);
    expect(t.issues.length).toBeGreaterThan(0);
  });
});

it('reports broken manifests and unsupported compose overrides rather than claiming full coverage', () => {
  const t = extractAppTopology([
    { path: 'apps/broken/package.json', content: '{oops' },
    { path: 'compose.yaml', content: 'services:\n  api:\n    build: {context: ., dockerfile: Customfile}\n    profiles: [dev]\n    ports: ["${PORT}:80"]\n' },
  ], parseProjectComponents);
  expect(t.issues).toContainEqual({ source: 'apps/broken/package.json', code: 'invalid' });
  expect(t.issues).toContainEqual({ source: 'compose.yaml', code: 'unsupported' });
  expect(t.nodes.find(n => n.name === 'api')?.exposure).toBe('unknown');
});

it('preserves workspace dependencies even when the shared root lock has no local version', () => {
  const t = extractAppTopology([
    manifest('apps/api/package.json', { express: '^4.0.0', '@shop/shared': 'workspace:*' }),
    { path: 'package-lock.json', content: JSON.stringify({ packages: { 'node_modules/express': { version: '4.21.2' } } }) },
  ], parseProjectComponents);
  const s = surface(t, [{ id: 'v', packageName: 'express', ecosystem: 'npm', installedVersion: '4.21.2', severity: 'high', status: 'open' }]);
  // A range is not a resolved installed version: leave the service ownership uncertain.
  expect(s.nodes.find(n => n.id === 'unassigned')?.findingIds).toContain('v');
});

it('does not turn a workspace root manifest and shared lock into a fictitious runtime owner', () => {
  const t = extractAppTopology([
    { path: 'package.json', content: JSON.stringify({ private: true, workspaces: ['apps/*'] }) },
    { path: 'package-lock.json', content: JSON.stringify({ packages: { 'node_modules/express': { version: '4.21.2' } } }) },
    manifest('apps/api/package.json', { express: '^4.0.0' }),
  ], parseProjectComponents);
  const s = surface(t, [{ id: 'v', packageName: 'express', ecosystem: 'npm', installedVersion: '4.21.2', severity: 'high', status: 'open' }]);
  expect(s.nodes.some(n => n.name === '.')).toBe(false);
  expect(s.nodes.find(n => n.id === 'unassigned')?.findingIds).toEqual(['v']);
  expect(s.issues?.length).toBeGreaterThan(0);
});

it('handles protocol-qualified ports and rejects structured port values without crashing the scan', () => {
  const t = extractAppTopology([{ path: 'compose.yaml', content: `services:
  api: {ports: ["8080:80/tcp"]}
  dns: {ports: ["53:53/udp"]}
  broken: {ports: [{target: 80, published: {toString: null}}]}
` }], parseProjectComponents);
  expect(t.nodes.find(n => n.name === 'api')?.exposure).toBe('host');
  expect(t.nodes.find(n => n.name === 'dns')?.exposure).toBe('host');
  expect(t.nodes.find(n => n.name === 'broken')?.exposure).toBe('unknown');
  expect(t.issues).toContainEqual({ source: 'compose.yaml', code: 'invalid' });
});

it('keeps prototype-like image names as unknown products', () => {
  const t = extractAppTopology([{ path: 'compose.yaml', content: 'services: {api: {image: __proto__}, other: {image: constructor}}' }], parseProjectComponents);
  expect(t.nodes.every(n => n.tech === null && n.kind === 'service')).toBe(true);
});

it('assigns a shared pnpm importer without inventing a root owner', () => {
  const t = extractAppTopology([
    { path: 'package.json', content: '{"private":true}' },
    { path: 'pnpm-lock.yaml', content: "lockfileVersion: '9.0'\nimporters:\n  .: {}\n  apps/api:\n    dependencies:\n      express: {specifier: ^4.0.0, version: 4.21.2}\npackages:\n  express@4.21.2: {}\n" },
    manifest('apps/api/package.json', { express: '^4.0.0' }),
  ], parseProjectComponents);
  const s = surface(t, [{ id: 'v', packageName: 'express', ecosystem: 'npm', installedVersion: '4.21.2', severity: 'high', status: 'open' }]);
  expect(s.nodes.some(n => n.id === 'package:.')).toBe(false);
  expect(s.nodes.find(n => n.id === 'unassigned')).toBeUndefined();
  expect(s.nodes.some(n => n.parentId === 'package:apps%2Fapi' && n.findingIds.includes('v'))).toBe(true);
  expect(s.issues?.length).toBeGreaterThan(0);
});

it('resolves npm workspace runtime closure with nearest nested versions and excludes unrelated/dev packages', () => {
  const t = extractAppTopology([
    manifest('apps/api/package.json', { express: '^4', shared: 'workspace:*' }),
    manifest('apps/web/package.json', { react: '^19' }),
    manifest('packages/shared/package.json', { pg: '^8' }),
    { path: 'package-lock.json', content: JSON.stringify({ packages: {
      'apps/api': { dependencies: { express: '^4', shared: 'workspace:*' } },
      'apps/web': { dependencies: { react: '^19' } },
      'packages/shared': { dependencies: { pg: '^8' } },
      'node_modules/shared': { link: true, resolved: 'packages/shared' },
      'node_modules/express': { version: '4.21.2', dependencies: { cookie: '^0.7' } },
      'node_modules/express/node_modules/cookie': { version: '0.7.2' },
      'node_modules/cookie': { version: '1.0.0' },
      'node_modules/pg': { version: '8.13.0' },
      'node_modules/react': { version: '19.0.0' },
      'node_modules/vitest': { version: '5.0.0', dev: true },
    } }) },
  ], parseProjectComponents);
  expect(t.inventories['package:apps%2Fapi']?.map(c => `${c.name}@${c.version}`).sort()).toEqual(['cookie@0.7.2', 'express@4.21.2', 'pg@8.13.0']);
  expect(t.inventories['package:apps%2Fweb']?.map(c => c.name)).toEqual(['react']);
});

it('reads pnpm importer ownership and snapshot closure without assigning another workspace dependencies', () => {
  const t = extractAppTopology([
    manifest('apps/api/package.json', { express: '^4' }),
    manifest('apps/web/package.json', { react: '^19' }),
    { path: 'pnpm-lock.yaml', content: `lockfileVersion: '9.0'
importers:
  apps/api:
    dependencies:
      express: {specifier: ^4, version: 4.21.2}
  apps/web:
    dependencies:
      react: {specifier: ^19, version: 19.0.0}
packages:
  express@4.21.2: {}
  cookie@0.7.2: {}
  react@19.0.0: {}
snapshots:
  express@4.21.2:
    dependencies: {cookie: 0.7.2}
  cookie@0.7.2: {}
  react@19.0.0: {}
` },
  ], parseProjectComponents);
  expect(t.inventories['package:apps%2Fapi']?.map(c => c.name).sort()).toEqual(['cookie', 'express']);
});

it('discovers configured endpoints only across shared networks, without retaining credentials or guessing interpolation', () => {
  const t = extractAppTopology([{ path: 'compose.yaml', content: `services:
  api:
    environment:
      DATABASE_URL: postgres://user:secret-value@db:5432/shop
      QUEUE_HOST: broker
      OTHER_URL: https://external.example.test
      UNKNOWN_HOST: \${CACHE_HOST}
      UNRELATED: isolated
      CACHE_HOST: isolated
    depends_on: [db]
  db: {image: postgres}
  broker: {image: rabbitmq}
  isolated: {image: redis, networks: [private]}
` }], parseProjectComponents);
  const api = t.nodes.find(n => n.name === 'api')!;
  const edges = t.edges.filter(e => e.from === api.id);
  expect(edges.filter(e => e.kind === 'flow').map(e => t.nodes.find(n => n.id === e.to)?.name).sort()).toEqual(['broker', 'db']);
  expect(JSON.stringify(t)).not.toMatch(/secret-value|external\.example|CACHE_HOST/);
  expect(t.issues).toContainEqual({ source: 'compose.yaml', code: 'unsupported' });
});

it('resolves same-file Compose extends with inherited environment and reports cycles', () => {
  const t = extractAppTopology([{ path: 'compose.yaml', content: `services:
  base:
    environment: {DB_HOST: db}
    image: app
  api:
    extends: {service: base}
  db: {image: postgres}
  a: {extends: {service: b}}
  b: {extends: {service: a}}
` }], parseProjectComponents);
  expect(t.edges.some(e => e.from.endsWith(':api') && e.to.endsWith(':db') && e.kind === 'flow')).toBe(true);
  expect(t.issues).toContainEqual({ source: 'compose.yaml', code: 'unsupported' });
});

it('resolves pnpm workspace links and never loops through cyclic local packages', () => {
  const t = extractAppTopology([
    manifest('apps/api/package.json', { shared: 'workspace:*' }),
    manifest('packages/shared/package.json', { pg: '^8' }),
    { path: 'pnpm-lock.yaml', content: `lockfileVersion: '9.0'
importers:
  apps/api:
    dependencies: {shared: {version: 'link:../../packages/shared'}}
  packages/shared:
    dependencies: {pg: {version: 8.13.0}, api: {version: 'link:../../apps/api'}}
packages:
  pg@8.13.0: {}
snapshots:
  pg@8.13.0: {}
` },
  ], parseProjectComponents);
  expect(t.inventories['package:apps%2Fapi']?.map(c => c.name)).toEqual(['pg']);
});

it('accepts network aliases and list environment, rejects ambiguous aliases and cross-file matches', () => {
  const t = extractAppTopology([
    { path: 'compose.yaml', content: `services:
  api:
    networks: [backend]
    environment: ['DATABASE_URL=postgres://private:secret@database:5432/shop', 'QUEUE_HOST=jobs', 'CACHE_HOST=ambiguous']
  db:
    image: postgres
    networks: {backend: {aliases: [database]}}
  jobs: {image: rabbitmq, networks: [backend]}
  cache1: {image: redis, networks: {backend: {aliases: [ambiguous]}}}
  cache2: {image: redis, networks: {backend: {aliases: [ambiguous]}}}
` },
    { path: 'other/compose.yaml', content: 'services: {db: {image: postgres}}' },
  ], parseProjectComponents);
  expect(t.edges.filter(e => e.kind === 'flow').map(e => e.to).sort()).toEqual(['compose:compose.yaml:db', 'compose:compose.yaml:jobs']);
  expect(JSON.stringify(t)).not.toContain('secret@');
  expect(t.issues).toContainEqual({ source: 'compose.yaml', code: 'unsupported' });
});

it('includes installed npm peer dependencies in the service runtime closure', () => {
  const t = extractAppTopology([
    manifest('apps/web/package.json', { renderer: '^1' }),
    { path: 'package-lock.json', content: JSON.stringify({ packages: {
      'apps/web': { dependencies: { renderer: '^1' } },
      'node_modules/renderer': { version: '1.0.0', peerDependencies: { react: '^19' } },
      'node_modules/react': { version: '19.0.0' },
    } }) },
  ], parseProjectComponents);
  expect(t.inventories['package:apps%2Fweb']?.map(c => c.name).sort()).toEqual(['react', 'renderer']);
});

it('resolves external extends and recursive includes into one graph with file evidence', () => {
  const t = extractAppTopology([
    { path: 'compose.yaml', content: `include: [infra/data.yaml]
services:
  api:
    extends: {file: common/base.yaml, service: app}
    environment: {DB_HOST: db}
` },
    { path: 'common/base.yaml', content: 'services: {app: {image: app, ports: ["127.0.0.1:8080:80"], environment: {QUEUE_HOST: jobs}}}' },
    { path: 'infra/data.yaml', content: 'include: [queue.yaml]\nservices: {db: {image: postgres}}' },
    { path: 'infra/queue.yaml', content: 'services: {jobs: {image: rabbitmq}}' },
  ], parseProjectComponents);
  expect(t.nodes.filter(n => !n.parentId).map(n => n.name).sort()).toEqual(['api', 'db', 'jobs']);
  expect(t.nodes.find(n => n.name === 'api')?.exposure).toBe('local');
  expect(t.nodes.find(n => n.name === 'api')?.source).toContain('common/base.yaml');
  expect(t.edges.filter(e => e.kind === 'flow')).toHaveLength(2);
  expect(t.issues).toEqual([]);
});

it('resolves included build contexts relative to their file and does not deploy extends templates', () => {
  const t = extractAppTopology([
    { path: 'compose.yaml', content: 'include: [apps/compose.yaml]\nservices: {api: {extends: {file: compose.base.yaml, service: template}}}' },
    { path: 'compose.base.yaml', content: 'services: {template: {image: nginx}}' },
    { path: 'apps/compose.yaml', content: 'services: {worker: {build: ./worker}}' },
    manifest('apps/worker/package.json', { express: '4.0.0' }),
  ], parseProjectComponents);
  expect(t.nodes.filter(n => !n.parentId).map(n => n.name).sort()).toEqual(['api', 'worker']);
  const worker = t.nodes.find(n => n.name === 'worker')!;
  expect(t.inventories[worker.id]?.map(c => c.name)).toContain('express');
});

it('reports include collisions, recursive references and unsafe references without importing secrets', () => {
  const t = extractAppTopology([
    { path: 'compose.yaml', content: 'include: [infra.yaml, ../outside.yaml, "https://example.test/private.yaml"]\nservices: {db: {image: postgres}}' },
    { path: 'infra.yaml', content: 'include: [compose.yaml]\nservices: {db: {image: mysql}}' },
    { path: '../outside.yaml', content: 'services: {private: {image: secret}}' },
  ], parseProjectComponents);
  expect(t.issues.length).toBeGreaterThan(0);
  expect(t.nodes.some(n => n.name === 'private')).toBe(false);
  expect(t.nodes.filter(n => n.name === 'db')).toHaveLength(1);
});

it('does not hide an independent cyclic configuration when another root is valid', () => {
  const t = extractAppTopology([
    { path: 'compose.yaml', content: 'services: {web: {image: nginx}}' },
    { path: 'other/compose.yaml', content: 'include: [compose.loop.yaml]\nservices: {api: {image: app}}' },
    { path: 'other/compose.loop.yaml', content: 'include: [compose.yaml]' },
  ], parseProjectComponents);
  expect(t.nodes.some(n => n.name === 'api')).toBe(true);
  expect(t.issues.length).toBeGreaterThan(0);
});

it('does not claim complete coverage for inherited networks missing from the composed model', () => {
  const t = extractAppTopology([
    { path: 'compose.yaml', content: 'services: {api: {extends: {file: base.yaml, service: app}}}' },
    { path: 'base.yaml', content: 'networks: {private: {}}\nservices: {app: {image: app, networks: [private]}}' },
  ], parseProjectComponents);
  expect(t.issues).toContainEqual({ source: 'compose.yaml', code: 'unsupported' });
});
