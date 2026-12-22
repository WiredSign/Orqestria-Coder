import { rmSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildBuiltinCatalog, curatedJson } from '../src/catalog/curated.ts';
import { buildProjectFoundations } from '../src/catalog/projectFoundations.ts';
import { digest } from '../src/catalog/bundle.ts';
import { loadOrCreateToken } from '../src/auth.ts';
import { createHttpServer } from '../src/http.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRuntime, scratchDir } from './helpers.ts';

const foundations = buildProjectFoundations(buildBuiltinCatalog());
const crm = foundations.find(({ bundle }) => bundle.package.id === 'orqestria-project-foundation-crm')!.bundle;
const request = { id: crm.package.id, version: crm.package.version };
let dir: string, rt: Runtime;
beforeEach(() => { dir = scratchDir(); rt = makeRuntime(dir, {}, { skillHomeDir: join(dir, 'isolated-person') }); });
afterEach(() => { rt.close(); cleanup(dir); });
const status = () => rt.catalog.status([request]).states[0]!;
async function install() {
  // Use the published serialization, whose blob key order differs from the in-memory builder.
  const preview = await rt.catalog.preview({ bundle: JSON.parse(curatedJson(crm)) });
  return rt.catalog.install({ previewId: preview.previewId, confirm: true, project: { name: 'Private customer project', parentPath: dir } }, 'test');
}

describe('public planning project installation status', () => {
  it('recognizes every exact shipped version before installation and omits unknown or private versions', () => {
    const requests = foundations.map(({ bundle }) => ({ id: bundle.package.id, version: bundle.package.version }));
    const states = rt.catalog.status([...requests, { ...request, version: '99.0.0+future' }, { id: 'private-package', version: '1.0.0' }]).states;
    expect(states).toHaveLength(requests.length);
    expect(states.map(({ id, version }) => ({ id, version }))).toEqual(requests);
    expect(states.every((state) => state.state === 'available' && state.installed === 0 && state.total > 1 && state.attention === 0)).toBe(true);
    expect(rt.catalog.status(requests).states).toEqual(states);
  });

  it('reports an exact retained template and live dependencies after installation, without requiring the original workspace instance', async () => {
    const receipt = await install();
    const complete = status();
    expect(complete.state).toBe('installed');
    expect(complete.installed).toBe(complete.total);
    expect(complete.attention).toBeGreaterThan(0); // Imported skills are not silently trusted.
    rmSync(rt.projects.get(receipt.root).repoPath, { recursive: true, force: true });
    expect(status()).toEqual(complete);
    const agent = Object.values(receipt.mappedIds.agents)[0]!;
    rt.db.prepare('DELETE FROM skill_assignments WHERE agent_id = ?').run(agent);
    rt.db.prepare('DELETE FROM agents WHERE id = ?').run(agent);
    expect(status()).toMatchObject({ state: 'partial', installed: complete.total - 1, total: complete.total });
  });

  it('does not certify altered saved bytes or an impostor with the same public slug and version', async () => {
    await install();
    const original = rt.db.prepare('SELECT id, bundle FROM catalog_templates').get() as { id: string; bundle: string };
    const forged = JSON.parse(original.bundle) as typeof crm;
    forged.entities.projects[0]!.name = 'Unrelated private project template';
    const altered = JSON.stringify(forged);
    rt.db.prepare('UPDATE catalog_templates SET bundle = ? WHERE id = ?').run(altered, original.id);
    expect(status()).toMatchObject({ state: 'partial', installed: status().total - 1 });
    // Updating the stored checksum does not turn different source content into this public package.
    rt.db.prepare('UPDATE catalog_templates SET id = ? WHERE id = ?').run(digest(altered), original.id);
    expect(status()).toMatchObject({ state: 'partial', installed: status().total - 1 });
    expect(rt.catalog.status([{ id: 'private-package', version: request.version }, { ...request, version: '1.0.0' }]).states).toEqual([]);
  });

  it('exposes only public identity and counts through the origin-restricted web bridge, without mutation or local project details', async () => {
    await install();
    const token = loadOrCreateToken(rt.config.tokenPath);
    const server: Server = createHttpServer(rt, { token });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    try {
      const before = rt.db.prepare('SELECT COUNT(*) AS total FROM events').get();
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/catalog/status`, {
        method: 'POST', headers: { Origin: 'https://orqestria.com', 'Content-Type': 'application/json' },
        body: JSON.stringify({ packages: [request, { id: 'private-package', version: '1.0.0' }] }),
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('access-control-allow-origin')).toBe('https://orqestria.com');
      const body = await response.json() as ReturnType<Runtime['catalog']['status']>;
      expect(body).toEqual({ protocol: 1, states: [status()], app: { project: null, computer: expect.any(String) } });
      expect(Object.keys(body.states[0]!).sort()).toEqual(['attention', 'id', 'installed', 'state', 'total', 'version']);
      const serialized = JSON.stringify(body);
      for (const privateValue of [token, dir, 'Private customer project']) expect(serialized).not.toContain(privateValue);
      expect(rt.db.prepare('SELECT COUNT(*) AS total FROM events').get()).toEqual(before);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
