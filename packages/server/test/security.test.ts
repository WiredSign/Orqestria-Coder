import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { git } from '../src/git.ts';
import { withLocale } from '../src/locale.ts';
import { createHttpServer } from '../src/http.ts';
import type { Runtime } from '../src/runtime.ts';
import { parseProjectComponents, satisfiesVulnerableRange, type SecurityFeedPayload } from '../src/security.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });
const writer: ScriptFn = async (req) => {
  if (req.role === 'reviewer') return { answer: APPROVE };
  if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, `${req.phase}-${req.agent.name}.txt`), 'patched\n');
  return { answer: `${req.phase} complete` };
};

describe('Security Intelligence', () => {
  it.each(['global', 'project'])('notifies for critical findings in %s monitor mode without tasks, once across repeated scans', async (scope) => {
    dir = scratchDir();
    const advisories: SecurityFeedPayload['advisories'] = ['critical', 'high'].map((severity) => ({
      id: `TEST-${severity}`, aliases: [], sourceId: 'orqestria-feed', ecosystem: 'npm',
      packageName: 'example', title: 'Example vulnerability', summary: 'Test advisory',
      severity: severity as 'critical' | 'high', vulnerableRange: '<2.0.0', fixedVersion: '2.0.0',
      exploitedKev: false, publishedAt: '2026-10-27T20:00:00.000Z',
    }));
    const rt = makeRuntime(dir, {}, { securityFetch: async (url) => new Response(JSON.stringify(
      url.includes('/api/security/feed.json') ? { advisories }
        : url.includes('endoflife.date/api/nodejs') ? [{ cycle: '18', eol: '2025-04-30', latest: '18.20.8' }]
        : { results: [] }), { status: 200 }) });
    runtimes.push(rt);
    const repo = await makeRepo(dir);
    writeFileSync(join(repo, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/example': { version: '1.0.0' } } }));
    writeFileSync(join(repo, '.nvmrc'), '18.20.0\n');
    const project = await rt.projects.register({ name: 'Portal', repoPath: repo, ...(scope === 'project' ? { settings: { securityMode: 'monitor' } } : {}) }, 'test');
    rt.security.setMode(scope === 'global' ? 'monitor' : 'auto_fix', 'test');
    await rt.security.syncAndScan('test');
    await rt.security.syncAndScan('test');
    const notices = rt.db.prepare("SELECT payload FROM events WHERE type = 'notice.posted'").all()
      .map((row) => JSON.parse(row.payload as string).notice);
    expect(notices).toEqual([expect.objectContaining({ type: 'security', advisoryId: 'TEST-critical', subject: expect.objectContaining({ projectId: project.id }) })]);
    expect(rt.workItems.list(project.id)).toHaveLength(0);
    expect(rt.security.overview().findings).toHaveLength(3);
    expect(rt.security.overview().projectModes[project.id]).toBe('monitor');
  });

  it('parses lockfiles across ecosystems and evaluates semver vulnerability ranges deterministically', () => {
    const components = parseProjectComponents([
      {
        path: 'package-lock.json',
        content: JSON.stringify({
          name: 'portal',
          lockfileVersion: 3,
          packages: {
            '': { name: 'portal', version: '1.0.0' },
            'node_modules/next': { version: '15.1.0' },
            'node_modules/@scope/pkg': { version: '2.3.4' },
          },
        }),
      },
      {
        path: 'composer.lock',
        content: JSON.stringify({
          packages: [{ name: 'laravel/framework', version: 'v11.5.0' }],
        }),
      },
      {
        path: 'requirements.txt',
        content: 'django==5.0.2\nrequests>=2.31.0\n',
      },
      {
        path: 'Cargo.lock',
        content: '[[package]]\nname = "tokio"\nversion = "1.36.0"\n',
      },
    ]);

    expect(components).toEqual(
      expect.arrayContaining([
        { ecosystem: 'npm', name: 'next', version: '15.1.0', sourceFile: 'package-lock.json' },
        { ecosystem: 'npm', name: '@scope/pkg', version: '2.3.4', sourceFile: 'package-lock.json' },
        { ecosystem: 'composer', name: 'laravel/framework', version: '11.5.0', sourceFile: 'composer.lock' },
        { ecosystem: 'pypi', name: 'django', version: '5.0.2', sourceFile: 'requirements.txt', direct: true },
        { ecosystem: 'cargo', name: 'tokio', version: '1.36.0', sourceFile: 'Cargo.lock' },
      ]),
    );

    expect(satisfiesVulnerableRange('15.1.0', '<15.2.3')).toBe(true);
    expect(satisfiesVulnerableRange('15.2.3', '<15.2.3')).toBe(false);
    expect(satisfiesVulnerableRange('14.1.0', '>=14.0.0 <14.2.25')).toBe(true);
    expect(satisfiesVulnerableRange('13.5.0', '>=14.0.0 <14.2.25')).toBe(false);
  });

  it('syncs orchestrated data sources, correlates lockfiles, creates supervised remediation tasks, and serves /api/security/feed.json', async () => {
    dir = scratchDir();
    const feedPayload: SecurityFeedPayload = {
      generatedAt: '2026-10-27T22:00:00.000Z',
      sources: ['orqestria-feed'],
      advisories: [
        {
          id: 'GHSA-next-auth-bypass',
          aliases: ['CVE-2025-29927'],
          sourceId: 'orqestria-feed',
          ecosystem: 'npm',
          packageName: 'next',
          title: 'Next.js Middleware Authorization Bypass',
          summary: 'A critical vulnerability in Next.js middleware allows authorization checks to be bypassed.',
          severity: 'critical',
          vulnerableRange: '>=14.0.0 <15.2.3',
          fixedVersion: '15.2.3',
          exploitedKev: true,
          publishedAt: '2026-10-27T20:00:00.000Z',
        },
      ],
    };

    const securityFetch = async (url: string) => {
      if (url.includes('/api/security/feed.json')) {
        return new Response(JSON.stringify(feedPayload), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('known_exploited_vulnerabilities.json')) {
        return new Response(JSON.stringify({ vulnerabilities: [{ cveID: 'CVE-2025-29927', dateAdded: '2026-10-27' }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    };

    const rt = makeRuntime(dir, {}, {
      backend: new ScriptedBackend({ script: writer }),
      skillHomeDir: join(dir, 'skill-home'),
      securityFetch,
    });
    runtimes.push(rt);

    const repo = await makeRepo(dir, 'ugyfelportal');
    writeFileSync(
      join(repo, 'package-lock.json'),
      JSON.stringify({
        name: 'ugyfelportal',
        lockfileVersion: 3,
        packages: {
          '': { name: 'ugyfelportal', version: '1.0.0' },
          'node_modules/next': { version: '15.1.0' },
        },
      }),
    );
    await git(repo, ['add', 'package-lock.json']);
    await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'add lockfile']);

    const project = await rt.projects.register({ name: 'Ügyfélportál', repoPath: repo }, 'test');
    rt.agents.create({ name: 'Orion', role: 'Architect, planner, backend developer', provider: 'claude-code' }, 'test');
    rt.agents.create({ name: 'Atlas', role: 'Debugger, tester, reviewer', provider: 'codex' }, 'test');
    rt.agents.create({ name: 'Nova', role: 'Tester, reviewer, researcher', provider: 'antigravity' }, 'test');

    // Default sources are seeded and orchestratable
    const initial = rt.security.overview();
    expect(initial.sources.map((s) => s.id)).toEqual(['orqestria-feed', 'osv', 'cisa-kev', 'github-advisories']);
    expect(initial.mode).toBe('auto_investigate');

    // Add a custom source and toggle one
    const added = rt.security.addSource({ name: 'Internal Advisory Feed', url: 'https://security.example.com/api/security/feed.json' }, 'test');
    expect(added.kind).toBe('custom');
    rt.security.toggleSource(added.id, false, 'test');
    expect(rt.security.overview().sources.find((s) => s.id === added.id)?.enabled).toBe(false);
    rt.security.removeSource(added.id, 'test');

    // Sync sources and scan projects
    const synced = await rt.security.syncAndScan('test');
    expect(synced.findings.length).toBe(1);
    const finding = synced.findings[0]!;
    expect(finding.projectId).toBe(project.id);
    expect(finding.projectName).toBe('Ügyfélportál');
    expect(finding.packageName).toBe('next');
    expect(finding.installedVersion).toBe('15.1.0');
    expect(finding.fixedVersion).toBe('15.2.3');
    expect(finding.severity).toBe('critical');
    expect(finding.exploitedKev).toBe(true);
    expect(finding.workItemId).toBeTruthy();

    // Wait for the auto_investigate run to reach waiting_approval at fix_plan
    await rt.orchestrator.waitForIdle();
    const afterPlan = rt.security.overview();
    const updatedFinding = afterPlan.findings[0]!;
    expect(updatedFinding.status).toBe('waiting_approval');
    expect(afterPlan.summary.monitoredProjects).toBe(1);
    expect(afterPlan.summary.actionRequired).toBe(1);
    expect(afterPlan).not.toHaveProperty('telemetry');
    const surface = afterPlan.attackSurface.find((p) => p.projectId === project.id)!;
    const frontend = surface.nodes.find((n) => n.kind === 'frontend')!;
    expect(frontend.tech).toContain('Next.js');
    expect(frontend.findingIds).toEqual([updatedFinding.id]);
    expect(frontend.exposure).toBe('unknown');

    // 1-click approve fix completes the remediation workflow
    await rt.security.approveFinding(updatedFinding.id, 'test');
    await rt.orchestrator.waitForIdle();
    const afterFix = rt.security.overview();
    expect(afterFix.findings[0]!.status).toBe('resolved');
    expect(afterFix.summary.actionRequired).toBe(0);
    expect(afterFix.summary.resolvedCount).toBe(1);

    // Feed endpoint returns standard SecurityFeedPayload
    const feed = rt.security.feed();
    expect(feed.advisories.some((a) => a.id === 'GHSA-next-auth-bypass')).toBe(true);
  });
  it('watches the production environment: runtimes and Linux on the live server, and what the code declares', async () => {
    dir = scratchDir();
    const year = new Date().getUTCFullYear();
    const endoflife: Record<string, unknown> = {
      php: [{ cycle: '8.4', eol: `${year + 3}-12-31`, latest: '8.4.14' }, { cycle: '8.1', eol: `${year - 1}-12-31`, latest: '8.1.33' }],
      ubuntu: [{ cycle: '24.04', eol: `${year + 3}-04-25` }],
    };
    let reachable = true;
    let inspection: Record<string, unknown> = {
      authenticated: true, runnerVersion: '1', os: { id: 'ubuntu', version: '24.04', supported: true }, docker: true, compose: true,
      freeBytes: 1, ports: { http: true, https: true }, activeRelease: null, previousRelease: null, ready: true,
      environment: { kernel: '6.8.0-45-generic', rebootRequired: false, securityUpdates: [{ name: 'libssl3', version: '3.0.13-0ubuntu3.4' }], runtimes: { php: '8.1.27' } },
    };
    const sshDocker = { inspectTarget: async (target: { id: string }) => {
      if (!reachable) throw new Error('timeout');
      return { ...inspection, targetId: target.id };
    } };
    const securityFetch = async (url: string) => {
      const product = /endoflife\.date\/api\/(\w+)\.json/.exec(url)?.[1];
      if (product) return new Response(JSON.stringify(endoflife[product] ?? []), { status: 200 });
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    };
    const rt = makeRuntime(dir, {}, { backend: new ScriptedBackend({ script: writer }), securityFetch, publishAdapters: { ssh_docker: sshDocker } as never });
    runtimes.push(rt);
    rt.security.setMode('monitor', 'test');

    const repo = await makeRepo(dir, 'shop');
    writeFileSync(join(repo, 'composer.json'), JSON.stringify({ require: { php: '^8.2' } }));
    writeFileSync(join(repo, 'Dockerfile'), 'FROM php:8.4-apache\n');
    await git(repo, ['add', '-A']);
    await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'runtime']);
    const project = await rt.projects.register({ name: 'Shop', repoPath: repo }, 'test');
    rt.publish.store.createTarget({ projectId: project.id, environment: 'live', provider: 'ssh_docker', state: 'ready',
      configuration: { ssh: { connection: { host: 'shop.example.com' } } } });

    const open = (overview: Awaited<ReturnType<typeof rt.security.syncAndScan>>) =>
      overview.findings.filter((f) => f.status !== 'resolved' && f.status !== 'dismissed').map((f) => f.advisoryId).sort();
    let synced = await rt.security.syncAndScan('test');
    expect(open(synced)).toEqual(['drift:php@shop.example.com', 'eol:php:8.1@shop.example.com', 'updates@shop.example.com']);
    expect(synced.findings.every((f) => f.ecosystem === 'environment')).toBe(true);
    // Read in the language of whoever opens the page, whatever language the scan ran in.
    expect(withLocale('hu', () => rt.security.overview()).findings.find((f) => f.advisoryId.startsWith('eol:'))!.title)
      .toBe('A(z) PHP 8.1 már nem kap biztonsági javítást');
    const env = synced.environments.find((e) => e.projectId === project.id)!;
    expect(env.declared.map((d) => [d.runtime, d.version, d.sourceFile])).toEqual([['php', '8.4', 'Dockerfile'], ['php', '^8.2', 'composer.json']]);
    expect(env.servers).toEqual([expect.objectContaining({ host: 'shop.example.com', reachable: true, os: { id: 'ubuntu', version: '24.04' } })]);

    // A server that does not answer resolves nothing: its old findings stay open.
    reachable = false;
    synced = await rt.security.syncAndScan('test');
    expect(open(synced)).toHaveLength(3);
    expect(synced.environments[0]!.servers[0]!.reachable).toBe(false);

    // Published again on PHP 8.4 with the updates installed: everything clears.
    reachable = true;
    inspection = { ...inspection, environment: { kernel: '6.8.0-45-generic', rebootRequired: false, securityUpdates: [], runtimes: { php: '8.4.14' } } };
    synced = await rt.security.syncAndScan('test');
    expect(open(synced)).toEqual([]);
  });

  it('keeps every locked version of a package, and a manifest range only where no lockfile names the package', () => {
    const components = parseProjectComponents([
      {
        path: 'package-lock.json',
        content: JSON.stringify({
          lockfileVersion: 3,
          packages: {
            '': { name: 'app', version: '1.0.0', dependencies: { lodash: '^4.17.21' } },
            'node_modules/lodash': { version: '4.17.21' },
            'node_modules/old-tool/node_modules/lodash': { version: '4.17.4' },
          },
        }),
      },
      { path: 'package.json', content: JSON.stringify({ dependencies: { lodash: '^4.17.0', solo: '^2.1.0' } }) },
    ]);
    const versions = (name: string) => components.filter((c) => c.name === name).map((c) => c.version).sort();
    expect(versions('lodash')).toEqual(['4.17.21', '4.17.4']);
    expect(versions('solo')).toEqual(['2.1.0']);
    expect(components.filter((c) => c.name === 'lodash').every((c) => c.direct)).toBe(true);
  });

  it('asks OSV.dev about every locked package and reads severity, affected range and fix from each record', async () => {
    dir = scratchDir();
    const vulns: Record<string, Record<string, unknown>> = {
      'GHSA-lodash-proto': {
        id: 'GHSA-lodash-proto',
        aliases: ['CVE-2019-10744'],
        summary: 'Prototype pollution in lodash',
        published: '2019-07-26T00:00:00Z',
        database_specific: { severity: 'CRITICAL' },
        affected: [{ package: { ecosystem: 'npm', name: 'lodash' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '4.17.12' }] }] }],
      },
      'GHSA-withdrawn': { id: 'GHSA-withdrawn', withdrawn: '2026-08-04T12:55:12Z', summary: 'Duplicate Advisory: lodash problem' },
      'OSV-lodash-dup': { id: 'OSV-lodash-dup', aliases: ['GHSA-lodash-proto'], summary: 'Same lodash problem, other database' },
      'PYSEC-late-1': {
        id: 'PYSEC-late-1',
        summary: 'Information exposure in pkg-1150',
        published: '2025-01-02T00:00:00Z',
        severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:U/C:L/I:N/A:N' }],
        affected: [{ package: { ecosystem: 'npm', name: 'pkg-1150' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '1.0.0' }, { fixed: '1.0.5' }] }] }],
      },
    };
    const batchSizes: number[] = [];
    const securityFetch = async (url: string, init?: RequestInit) => {
      if (url.endsWith('/v1/querybatch')) {
        const { queries } = JSON.parse(String(init?.body)) as { queries: Array<{ package: { name: string }; version: string }> };
        batchSizes.push(queries.length);
        const results = queries.map((q) => {
          if (q.package.name === 'lodash' && q.version === '4.17.4') return { vulns: [{ id: 'GHSA-lodash-proto', modified: '2024-01-01T00:00:00Z' }, { id: 'OSV-lodash-dup', modified: '2024-01-01T00:00:00Z' }, { id: 'GHSA-withdrawn', modified: '2026-08-04T12:55:12Z' }] };
          if (q.package.name === 'pkg-1150' && vulns['PYSEC-late-1']) return { vulns: [{ id: 'PYSEC-late-1', modified: '2025-01-02T00:00:00Z' }] };
          return {};
        });
        return new Response(JSON.stringify({ results }), { status: 200 });
      }
      const vulnId = /\/v1\/vulns\/([^/]+)$/.exec(url)?.[1];
      if (vulnId) return vulns[vulnId] ? new Response(JSON.stringify(vulns[vulnId]), { status: 200 }) : new Response('{}', { status: 404 });
      return new Response(JSON.stringify({ advisories: [], vulnerabilities: [] }), { status: 200 });
    };
    const rt = makeRuntime(dir, {}, { backend: new ScriptedBackend({ script: writer }), skillHomeDir: join(dir, 'skill-home'), securityFetch });
    runtimes.push(rt);
    rt.security.setMode('monitor', 'test');

    const repo = await makeRepo(dir, 'nagy-projekt');
    const packages: Record<string, { version: string }> = {
      'node_modules/lodash': { version: '4.17.21' },
      'node_modules/old-tool/node_modules/lodash': { version: '4.17.4' },
    };
    for (let i = 0; i < 1200; i++) packages[`node_modules/pkg-${i}`] = { version: '1.0.0' };
    writeFileSync(join(repo, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'nagy' }, ...packages } }));
    await git(repo, ['add', 'package-lock.json']);
    await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'lockfile']);
    await rt.projects.register({ name: 'Nagy projekt', repoPath: repo }, 'test');

    const synced = await rt.security.syncAndScan('test');
    expect(batchSizes.reduce((a, b) => a + b, 0)).toBe(1202);
    expect(Math.max(...batchSizes)).toBeLessThanOrEqual(1000);

    const byPackage = Object.fromEntries(synced.findings.map((f) => [f.packageName, f]));
    expect(Object.keys(byPackage).sort()).toEqual(['lodash', 'pkg-1150']);
    expect(byPackage.lodash).toMatchObject({ installedVersion: '4.17.4', fixedVersion: '4.17.12', severity: 'critical', title: 'Prototype pollution in lodash' });
    expect(byPackage['pkg-1150']).toMatchObject({ installedVersion: '1.0.0', fixedVersion: '1.0.5', severity: 'medium' });
    expect(synced.sources.find((s) => s.id === 'osv')).toMatchObject({ lastError: null, advisoryCount: 2 });

    // What OSV.dev stops reporting leaves the catalogue, and its finding resolves.
    delete vulns['PYSEC-late-1'];
    const resynced = await rt.security.syncAndScan('test');
    expect(resynced.findings.find((f) => f.packageName === 'pkg-1150')?.status).toBe('resolved');
    expect(rt.security.feed().advisories.map((a) => a.id)).toEqual(['GHSA-lodash-proto']);
  });

  it('marks packages only development uses, from the lockfiles and the manifests', () => {
    const components = parseProjectComponents([
      {
        path: 'package-lock.json',
        content: JSON.stringify({
          lockfileVersion: 3,
          packages: {
            'node_modules/express': { version: '4.19.0' },
            'node_modules/postcss': { version: '8.4.0', dev: true },
            'node_modules/fsevents': { version: '2.3.3', devOptional: true },
          },
        }),
      },
      { path: 'composer.lock', content: JSON.stringify({ packages: [{ name: 'laravel/framework', version: 'v12.0.0' }], 'packages-dev': [{ name: 'phpunit/phpunit', version: '11.0.0' }] }) },
      { path: 'web/package.json', content: JSON.stringify({ dependencies: { react: '^19.0.0' }, devDependencies: { vite: '^6.0.0' } }) },
    ]);
    const dev = Object.fromEntries(components.map((c) => [c.name, Boolean(c.dev)]));
    expect(dev).toEqual({ express: false, postcss: true, fsevents: true, 'laravel/framework': false, 'phpunit/phpunit': true, react: false, vite: true });
  });

  it('asks for action only on a package that ships and is critical, high or exploited; the rest are notices', async () => {
    dir = scratchDir();
    const advisory = (id: string, packageName: string, severity: 'critical' | 'high' | 'medium', exploitedKev = false): SecurityFeedPayload['advisories'][number] => ({
      id, aliases: [], sourceId: 'orqestria-feed', ecosystem: 'npm', packageName, title: `${packageName} problem`, summary: 'A vulnerability.',
      severity, vulnerableRange: '<9.0.0', fixedVersion: '9.0.0', exploitedKev, publishedAt: '2026-10-27T20:00:00.000Z',
    });
    const feed = { generatedAt: '2026-10-30T00:00:00Z', advisories: [
      advisory('GHSA-ship-1', 'express', 'high'),
      advisory('GHSA-ship-2', 'express', 'critical'),
      advisory('GHSA-medium', 'qs', 'medium'),
      advisory('GHSA-kev-medium', 'cookie', 'medium', true),
      advisory('GHSA-build', 'postcss', 'critical'),
    ] };
    const securityFetch = async (url: string) =>
      new Response(JSON.stringify(url.includes('/api/security/feed.json') ? feed : { vulnerabilities: [], results: [] }), { status: 200 });
    const rt = makeRuntime(dir, {}, { backend: new ScriptedBackend({ script: writer }), skillHomeDir: join(dir, 'skill-home'), securityFetch });
    runtimes.push(rt);
    rt.agents.create({ name: 'Orion', role: 'Architect, planner, backend developer', provider: 'claude-code' }, 'test');
    rt.agents.create({ name: 'Atlas', role: 'Debugger, tester, reviewer', provider: 'codex' }, 'test');
    const repo = await makeRepo(dir, 'webshop');
    writeFileSync(join(repo, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {
      'node_modules/express': { version: '4.0.0' },
      'node_modules/qs': { version: '6.0.0' },
      'node_modules/cookie': { version: '0.5.0' },
      'node_modules/postcss': { version: '8.0.0', dev: true },
    } }));
    await git(repo, ['add', 'package-lock.json']);
    await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'lockfile']);
    await rt.projects.register({ name: 'Webshop', repoPath: repo }, 'test');

    const synced = await rt.security.syncAndScan('test');
    const view = Object.fromEntries(synced.findings.map((f) => [f.advisoryId, { devOnly: f.devOnly, urgent: f.urgent, task: Boolean(f.workItemId) }]));
    expect(view).toEqual({
      'GHSA-ship-1': { devOnly: false, urgent: true, task: true },
      'GHSA-ship-2': { devOnly: false, urgent: true, task: true },
      'GHSA-kev-medium': { devOnly: false, urgent: true, task: true },
      'GHSA-medium': { devOnly: false, urgent: false, task: false },
      'GHSA-build': { devOnly: true, urgent: false, task: false },
    });
    // One package to update is one thing to do, however many advisories it has.
    expect(synced.summary.actionRequired).toBe(2);
    // Orqestria Finance (2026-12-13): a build-only package (cross-spawn) raised a "critical vulnerability" alert with no
    // way to act on it. Only a shipped critical package reaches the person as an alert.
    const alerted = rt.db.prepare("SELECT json_extract(payload, '$.notice.advisoryId') AS id FROM events WHERE type = 'notice.posted' AND json_extract(payload, '$.notice.type') = 'security'").all() as Array<{ id: string }>;
    expect(alerted.map((row) => row.id)).toEqual(['GHSA-ship-2']);
    await rt.orchestrator.waitForIdle();
  });

  it('shows OSV.dev and CISA KEV as unreachable when they do not answer', async () => {
    dir = scratchDir();
    const securityFetch = async (url: string) => {
      if (url.includes('api.osv.dev')) throw new Error('offline');
      if (url.includes('known_exploited_vulnerabilities.json')) return new Response('busy', { status: 503 });
      return new Response(JSON.stringify({ advisories: [] }), { status: 200 });
    };
    const rt = makeRuntime(dir, {}, { backend: new ScriptedBackend({ script: writer }), skillHomeDir: join(dir, 'skill-home'), securityFetch });
    runtimes.push(rt);
    const repo = await makeRepo(dir, 'offline');
    writeFileSync(join(repo, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/left-pad': { version: '1.0.0' } } }));
    await git(repo, ['add', 'package-lock.json']);
    await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'lockfile']);
    await rt.projects.register({ name: 'Offline', repoPath: repo }, 'test');

    const synced = await rt.security.syncAndScan('test');
    expect(synced.sources.find((s) => s.id === 'osv')!.lastError).toBe('unreachable');
    expect(synced.sources.find((s) => s.id === 'cisa-kev')!.lastError).toBe('unreachable');
  });

  it('mirrors the orqestria feed and never injects built-in advisories when it is empty or unreachable', async () => {
    dir = scratchDir();
    const advisory = (id: string): SecurityFeedPayload['advisories'][number] => ({
      id,
      aliases: [],
      sourceId: 'github-advisories',
      ecosystem: 'npm',
      packageName: 'left-pad',
      title: `Problem ${id}`,
      summary: 'A vulnerability.',
      severity: 'high',
      vulnerableRange: '<2.0.0',
      fixedVersion: '2.0.0',
      exploitedKev: false,
      publishedAt: '2026-10-27T20:00:00.000Z',
    });
    let feed: Response | Error = new Response(JSON.stringify({ generatedAt: null, advisories: [] }), { status: 200 });
    const securityFetch = async (url: string) => {
      if (url.includes('/api/security/feed.json')) {
        if (feed instanceof Error) throw feed;
        return feed.clone();
      }
      return new Response(JSON.stringify({ vulnerabilities: [], results: [] }), { status: 200 });
    };
    const rt = makeRuntime(dir, {}, { backend: new ScriptedBackend({ script: writer }), skillHomeDir: join(dir, 'skill-home'), securityFetch });
    runtimes.push(rt);
    const orqestriaSource = () => rt.security.overview().sources.find((s) => s.id === 'orqestria-feed')!;

    await rt.security.syncAndScan('test');
    expect(rt.security.feed().advisories).toEqual([]);
    expect(orqestriaSource().advisoryCount).toBe(0);

    feed = new Response(JSON.stringify({ generatedAt: '2026-10-28T00:00:00Z', advisories: [advisory('GHSA-a'), advisory('GHSA-b')] }), { status: 200 });
    await rt.security.syncAndScan('test');
    expect(rt.security.feed().advisories.map((a) => a.id).sort()).toEqual(['GHSA-a', 'GHSA-b']);

    feed = new Response(JSON.stringify({ generatedAt: '2026-10-28T01:00:00Z', advisories: [advisory('GHSA-b')] }), { status: 200 });
    await rt.security.syncAndScan('test');
    expect(rt.security.feed().advisories.map((a) => a.id)).toEqual(['GHSA-b']);

    feed = new Error('offline');
    await rt.security.syncAndScan('test');
    expect(rt.security.feed().advisories.map((a) => a.id)).toEqual(['GHSA-b']);
    expect(orqestriaSource().lastError).toBe('unreachable');

    feed = new Response('busy', { status: 503 });
    await rt.security.syncAndScan('test');
    expect(rt.security.feed().advisories.map((a) => a.id)).toEqual(['GHSA-b']);
    expect(orqestriaSource().lastError).toBe('unreachable');
  });
});
