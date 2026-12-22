import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadOrCreateToken } from '../src/auth.ts';
import { DomainError } from '../src/errors.ts';
import { createHttpServer } from '../src/http.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const dirs: string[] = [];
const runtimes: Runtime[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise((resolve) => s.close(resolve));
  for (const rt of runtimes.splice(0)) await rt.close?.();
  for (const d of dirs.splice(0)) cleanup(d);
});

async function setup() {
  const dir = scratchDir();
  dirs.push(dir);
  const rt = makeRuntime(dir);
  runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Demo' }, 'test');
  const other = await rt.projects.register({ repoPath: await makeRepo(dir, 'other'), name: 'Other' }, 'test');
  const secretFiles = () => { try { return readdirSync(join(rt.config.home, 'secrets')).length; } catch { return 0; } };
  return { rt, project, other, keys: rt.projectKeys, secretFiles };
}

describe('project keys', () => {
  it('stores a value by reference and hands it to the project only', async () => {
    const f = await setup();
    expect(f.keys.names(f.project.id)).toEqual([]);
    f.keys.set(f.project.id, 'STRIPE_KEY', 'sk_live_123456789');
    f.keys.set(f.project.id, 'DATABASE_URL', 'postgres://u:p@h/db');
    expect(f.keys.names(f.project.id)).toEqual(['DATABASE_URL', 'STRIPE_KEY']);
    expect(f.keys.environment(f.project.id)).toEqual({ DATABASE_URL: 'postgres://u:p@h/db', STRIPE_KEY: 'sk_live_123456789' });
    expect(f.keys.environment(f.other.id)).toEqual({});
    const row = f.rt.db.prepare('SELECT secret_ref FROM project_keys WHERE name = ?').get('STRIPE_KEY') as { secret_ref: string };
    expect(row.secret_ref).toMatch(/^file:/);
  });

  it('replacing deletes the old value; removing deletes it all', async () => {
    const f = await setup();
    f.keys.set(f.project.id, 'STRIPE_KEY', 'first-value');
    f.keys.set(f.project.id, 'STRIPE_KEY', 'second-value');
    expect(f.secretFiles()).toBe(1);
    expect(f.keys.environment(f.project.id)).toEqual({ STRIPE_KEY: 'second-value' });
    f.keys.remove(f.project.id, 'STRIPE_KEY');
    expect(f.secretFiles()).toBe(0);
    expect(f.keys.names(f.project.id)).toEqual([]);
  });

  it('refuses names that change how programs run, and empty values', async () => {
    const f = await setup();
    for (const name of ['path', 'PATH', 'HOME', 'GIT_DIR', 'SSH_AUTH_SOCK', 'NODE_OPTIONS', 'DYLD_INSERT_LIBRARIES', 'ORQESTRIA_TOKEN', '1KEY', 'BASH_ENV']) {
      expect(() => f.keys.set(f.project.id, name, 'value-1234')).toThrow(DomainError);
    }
    expect(() => f.keys.set(f.project.id, 'STRIPE_KEY', '')).toThrow(DomainError);
    for (const name of ['DATABASE_URL', 'AWS_ACCESS_KEY_ID', 'PGPASSWORD', 'DB_PASSWORD']) f.keys.set(f.project.id, name, 'value-1234');
    expect(f.keys.names(f.project.id)).toHaveLength(4);
    expect(f.secretFiles()).toBe(4);
  });

  it('the API lists names only and refuses a bad name', async () => {
    const f = await setup();
    const server = createHttpServer(f.rt, { token: loadOrCreateToken(f.rt.config.tokenPath), defaultHome: join(dirs[0]!, 'default-home') });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const token = loadOrCreateToken(f.rt.config.tokenPath);
    const api = (method: string, path: string, body?: unknown) => fetch(base + path, {
      method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const path = `/api/projects/${f.project.id}/keys`;
    expect((await api('PUT', `${path}/STRIPE_KEY`, { value: 'sk_live_123456789' })).status).toBe(200);
    expect((await api('PUT', `${path}/GIT_DIR`, { value: 'x-12345678' })).status).toBe(400);
    const listed = await (await api('GET', path)).text();
    expect(JSON.parse(listed)).toEqual({ names: ['STRIPE_KEY'] });
    expect(listed).not.toContain('sk_live');
    expect((await api('DELETE', `${path}/STRIPE_KEY`)).status).toBe(200);
    expect(await (await api('GET', path)).json()).toEqual({ names: [] });
  });
});
