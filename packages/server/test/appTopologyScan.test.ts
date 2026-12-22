import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { git } from '../src/git.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

describe('persisted topology scan', () => {
  it('reads committed nested services, retains a sanitized snapshot and reports file bounds', async () => {
    const dir = scratchDir(); // Retained deliberately: never delete a test database.
    const rt = makeRuntime(dir, {}, { securityFetch: async (url) => new Response(JSON.stringify(url.includes('/api/security/feed.json') ? { advisories: [{ id: 'TOPOLOGY-TEST', ecosystem: 'npm', packageName: 'express', title: 'Fixture advisory', summary: 'Fixture', severity: 'high', vulnerableRange: '<5.0.0', fixedVersion: '5.0.0', aliases: [], exploitedKev: false, publishedAt: '2026-11-01T00:00:00Z' }] } : { results: [] })) });
    try {
      const repo = await makeRepo(dir);
      mkdirSync(join(repo, 'apps/api'), { recursive: true });
      writeFileSync(join(repo, 'apps/api/package.json'), JSON.stringify({ dependencies: { express: '4.0.0' } }));
      writeFileSync(join(repo, 'compose.yaml'), 'services:\n  api:\n    build: ./apps/api\n    depends_on: [db]\n    environment: {SECRET: scan-test-secret}\n  db:\n    image: postgres:16\n');
      await git(repo, ['add', '.']);
      await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'topology fixture']);
      const project = await rt.projects.register({ name: 'Shop', repoPath: repo }, 'test');
      rt.security.setMode('monitor', 'test');
      const scanned = await rt.security.syncAndScan('test');
      expect(scanned.findings.some(f => f.packageName === 'express' && f.status === 'open')).toBe(true);
      const surface = scanned.attackSurface.find(s => s.projectId === project.id)!;
      expect(surface.nodes.filter(n => !n.parentId).map(n => n.name)).toEqual(['api', 'db']);
      expect(surface.edges.some(e => e.kind === 'dependency')).toBe(true);
      const stored = rt.db.prepare('SELECT topology_json, commit_sha FROM security_project_scans WHERE project_id = ?').get(project.id)!;
      expect(stored.commit_sha).toBeTruthy();
      expect(String(stored.topology_json)).not.toContain('scan-test-secret');
      writeFileSync(join(repo, 'compose.yaml'), 'services: {different: {image: mysql}}');
      expect(rt.security.overview().attackSurface).toEqual(scanned.attackSurface);
      writeFileSync(join(repo, 'apps/api/package.json'), ' '.repeat(1_000_001));
      writeFileSync(join(repo, 'package.json'), JSON.stringify({ dependencies: { unrelated: '1.0.0' } }));
      await git(repo, ['add', '.']);
      await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'oversized fixture']);
      const partial = await rt.security.syncAndScan('test');
      expect(partial.findings.find(f => f.packageName === 'express')?.status).toBe('open');
      expect(partial.attackSurface[0]?.issues).toContainEqual({ source: 'apps/api/package.json', code: 'limit' });
    } finally { rt.close(); }
  });
});

it('does not follow working-copy manifest symlinks', async () => {
  const dir = scratchDir();
  const rt = makeRuntime(dir, {}, { securityFetch: async () => new Response(JSON.stringify({ results: [], advisories: [] })) });
  try {
    const repo = await makeRepo(dir);
    writeFileSync(join(dir, 'outside.json'), JSON.stringify({ dependencies: { private_package: '1.0.0' } }));
    symlinkSync(join(dir, 'outside.json'), join(repo, 'package.json'));
    const project = await rt.projects.register({ name: 'Local', repoPath: repo }, 'test');
    rt.security.setMode('monitor', 'test');
    const scanned = await rt.security.syncAndScan('test');
    expect(scanned.attackSurface.find(s => s.projectId === project.id)?.issues).toContainEqual({ source: 'package.json', code: 'invalid' });
    expect(JSON.stringify(scanned.attackSurface)).not.toContain('private_package');
  } finally { rt.close(); }
});

it('loads only explicitly referenced Compose fragments from the same Git snapshot', async () => {
  const dir = scratchDir();
  const rt = makeRuntime(dir, {}, { securityFetch: async () => new Response(JSON.stringify({ results: [], advisories: [] })) });
  try {
    const repo = await makeRepo(dir);
    mkdirSync(join(repo, 'infra'));
    writeFileSync(join(repo, 'compose.yaml'), 'include: [infra/db.yaml, infra/linked.yaml]\nservices: {api: {extends: {file: infra/base.yaml, service: app}}}');
    writeFileSync(join(repo, 'infra/base.yaml'), 'services: {app: {image: app, environment: {DB_HOST: db, PASSWORD: never-persist-me}}}');
    writeFileSync(join(repo, 'infra/db.yaml'), 'services: {db: {image: postgres}}');
    writeFileSync(join(dir, 'outside.yaml'), 'services: {outside: {image: redis}}');
    symlinkSync(join(dir, 'outside.yaml'), join(repo, 'infra/linked.yaml'));
    writeFileSync(join(repo, 'unrelated.yaml'), 'services: {private: {image: redis}}');
    await git(repo, ['add', '.']);
    await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'multi-file topology fixture']);
    // Working copy differs: composition must still use the scanned commit.
    writeFileSync(join(repo, 'infra/db.yaml'), 'services: {db: {image: mysql}}');
    const project = await rt.projects.register({ name: 'Multi-file', repoPath: repo }, 'test');
    rt.security.setMode('monitor', 'test');
    const scanned = await rt.security.syncAndScan('test');
    const surface = scanned.attackSurface.find(s => s.projectId === project.id)!;
    expect(surface.nodes.filter(n => !n.parentId).map(n => n.name).sort()).toEqual(['api', 'db']);
    expect(surface.nodes.find(n => n.name === 'db')?.tech).toBe('PostgreSQL');
    expect(surface.issues).toContainEqual({ source: 'infra/linked.yaml', code: 'limit' });
    expect(surface.edges.some(e => e.kind === 'flow')).toBe(true);
    expect(JSON.stringify(surface)).not.toContain('never-persist-me');
  } finally { rt.close(); }
});

it('persists bounded source layers with locations but without source bodies', async () => {
  const dir = scratchDir();
  const rt = makeRuntime(dir, {}, { securityFetch: async () => new Response(JSON.stringify({results:[],advisories:[]})) });
  try {
    const repo = await makeRepo(dir);
    mkdirSync(join(repo,'src'));
    writeFileSync(join(repo,'package.json'),'{"dependencies":{"express":"4.0.0"}}');
    writeFileSync(join(repo,'src/routes.ts'),"import express from 'express'; import { OrderController } from './OrderController'; const app = express(); app.get('/orders',OrderController.list);");
    writeFileSync(join(repo,'src/OrderController.ts'),"export class OrderController { static list() { const password = 'PRIVATE-SOURCE-LITERAL'; return []; } }");
    await git(repo,['add','.']);
    await git(repo,['-c','user.name=test','-c','user.email=test@localhost','commit','-qm','source layer fixture']);
    const project = await rt.projects.register({name:'Source layers',repoPath:repo},'test');
    rt.security.setMode('monitor','test');
    const scanned = await rt.security.syncAndScan('test');
    const surface = scanned.attackSurface.find(s=>s.projectId===project.id)!;
    expect(surface.nodes.some(n=>n.kind==='endpoint')).toBe(true);
    expect(surface.nodes.some(n=>n.name==='OrderController' && n.source==='src/OrderController.ts:1')).toBe(true);
    const stored=rt.db.prepare('SELECT topology_json FROM security_project_scans WHERE project_id = ?').get(project.id)!;
    expect(String(stored.topology_json)).not.toContain('PRIVATE-SOURCE-LITERAL');
  } finally {rt.close();}
});

it('keeps committed manifestless module snapshots separate from uncommitted manifests', async()=>{
 const dir=scratchDir();
 const rt=makeRuntime(dir,{}, {securityFetch:async()=>new Response(JSON.stringify({results:[],advisories:[]}))});
 try {
  const repo=await makeRepo(dir);
  writeFileSync(join(repo,'main.go'),'package main\nfunc main() {}');
  await git(repo,['add','.']);
  await git(repo,['-c','user.name=test','-c','user.email=test@localhost','commit','-qm','manifestless source']);
  writeFileSync(join(repo,'package.json'),'{"dependencies":{"uncommitted-only":"1.0.0"}}');
  const project=await rt.projects.register({name:'Modules',repoPath:repo},'test'); rt.security.setMode('monitor','test');
  const scanned=await rt.security.syncAndScan('test'); const surface=scanned.attackSurface.find(s=>s.projectId===project.id)!;
  expect(surface.nodes.some(n=>n.kind==='module' && n.source==='main.go')).toBe(true);
  const stored=rt.db.prepare('SELECT topology_json, commit_sha FROM security_project_scans WHERE project_id = ?').get(project.id)!;
  expect(stored.commit_sha).toBeTruthy(); expect(String(stored.topology_json)).not.toContain('uncommitted-only');
 } finally {rt.close();}
});
