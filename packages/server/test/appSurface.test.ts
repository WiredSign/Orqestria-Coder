import { describe, expect, it } from 'vitest';
import { buildAppSurface, type AppSurfaceFindingInput } from '../src/appSurface.ts';
import { parseProjectComponents, type ProjectComponent } from '../src/security.ts';

const npm = (name: string, direct = true): ProjectComponent => ({
  ecosystem: 'npm',
  name,
  version: '1.0.0',
  sourceFile: 'package-lock.json',
  ...(direct ? { direct: true } : {}),
});

const finding = (over: Partial<AppSurfaceFindingInput>): AppSurfaceFindingInput => ({
  id: 'f-1',
  packageName: 'pg',
  severity: 'high',
  status: 'open',
  ...over,
});

describe('application surface map', () => {
  it('derives the parts of an application from its direct dependencies', () => {
    const surface = buildAppSurface({
      projectId: 'p1',
      projectName: 'Portal',
      components: [npm('react'), npm('express'), npm('pg'), npm('next-auth'), npm('stripe'), npm('@aws-sdk/client-s3'), npm('jose', false)],
      findings: [],
    });

    expect(surface.nodes.map((n) => [n.kind, n.tech])).toEqual([
      ['internet', null],
      ['frontend', 'React'],
      ['backend', 'Express'],
      ['auth', 'Auth.js'],
      ['database', 'PostgreSQL'],
      ['integration', 'Stripe'],
      ['cloud', 'AWS'],
    ]);
    expect(surface.nodes.find((n) => n.kind === 'frontend')!.exposure).toBe('public');
    expect(surface.nodes.find((n) => n.kind === 'database')!.exposure).toBe('internal');
    expect(surface.edges.map((e) => `${e.from}>${e.to}:${e.kind}`)).toEqual([
      'internet>frontend:flow',
      'internet>backend:flow',
      'frontend>backend:flow',
      'backend>auth:flow',
      'backend>database:flow',
      'backend>integration-stripe:flow',
      'cloud>backend:hosts',
    ]);
  });

  it('lights up the part a finding affects and the connections around it', () => {
    const surface = buildAppSurface({
      projectId: 'p1',
      projectName: 'Portal',
      components: [npm('react'), npm('express'), npm('pg')],
      findings: [
        finding({ id: 'f-pg', packageName: 'pg', severity: 'high' }),
        finding({ id: 'f-lodash', packageName: 'lodash', severity: 'medium' }),
        finding({ id: 'f-old', packageName: 'react', severity: 'critical', status: 'resolved' }),
      ],
    });

    const db = surface.nodes.find((n) => n.kind === 'database')!;
    expect(db.findingIds).toEqual(['f-pg']);
    expect(db.severity).toBe('high');
    expect(surface.nodes.find((n) => n.kind === 'backend')!.findingIds).toEqual(['f-lodash']);
    expect(surface.nodes.find((n) => n.kind === 'frontend')!.severity).toBeNull();
    expect(surface.edges.find((e) => e.to === 'database')!.atRisk).toBe(true);
    expect(surface.edges.find((e) => e.from === 'internet' && e.to === 'frontend')!.atRisk).toBe(false);
  });

  it('adds the part a finding needs when the dependencies did not reveal it', () => {
    const surface = buildAppSurface({
      projectId: 'p1',
      projectName: 'Portal',
      components: [npm('react')],
      findings: [finding({ id: 'f-pg', packageName: 'pg' })],
    });

    expect(surface.nodes.map((n) => n.kind)).toEqual(['internet', 'frontend', 'database']);
    expect(surface.nodes.find((n) => n.kind === 'database')!.tech).toBe('PostgreSQL');
    expect(surface.edges.map((e) => `${e.from}>${e.to}`)).toEqual(['internet>frontend', 'frontend>database']);
  });

  it('marks the dependencies a project names itself as direct', () => {
    const components = parseProjectComponents([
      {
        path: 'package-lock.json',
        content: JSON.stringify({
          lockfileVersion: 3,
          packages: {
            '': { name: 'portal', dependencies: { express: '^4.21.0' }, devDependencies: { vite: '^6.0.0' } },
            'node_modules/express': { version: '4.21.0' },
            'node_modules/vite': { version: '6.0.1' },
            'node_modules/jose': { version: '5.0.0' },
          },
        }),
      },
    ]);

    expect(components.find((c) => c.name === 'express')!.direct).toBe(true);
    expect(components.find((c) => c.name === 'vite')!.direct).toBe(true);
    expect(components.find((c) => c.name === 'jose')!.direct).toBeUndefined();
  });
});
