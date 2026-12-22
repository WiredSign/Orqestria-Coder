import { mkdirSync, readlinkSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DomainError } from '../src/errors.ts';
import { EnvironmentManager } from '../src/environment/manager.ts';
import { EnvironmentDeclined, type EnvironmentProvider, type EnvironmentStatus } from '../src/environment/provider.ts';
import { satisfies, type ToolRequirement } from '../src/environment/requirements.ts';
import { EnvironmentService } from '../src/environment/service.ts';
import type { Offer, ToolFound, ToolSource } from '../src/environment/source.ts';
import { EnvironmentStore } from '../src/environment/store.ts';
import { cleanup, scratchDir } from './helpers.ts';

let dir: string;
beforeEach(() => { dir = scratchDir(); });
afterEach(() => cleanup(dir));

/** A source with programs in `<dir>/<id>/`; `adds` are what it can supply (made on supply). */
function source(id: string, has: Record<string, string>, adds: Record<string, string> = {}, ready: () => boolean = () => true) {
  const folder = join(dir, id);
  mkdirSync(folder, { recursive: true });
  const tools = { ...has };
  const make = (name: string) => writeFileSync(join(folder, name), '#!/bin/sh\n');
  for (const name of Object.keys(tools)) make(name);
  const calls = { supply: [] as string[][] };
  const s: ToolSource = {
    id,
    async find(need: ToolRequirement): Promise<ToolFound> {
      const version = tools[need.name];
      if (!version) return { miss: 'not_found' };
      if (!satisfies(version, need.version)) return { miss: 'version' };
      return { name: need.name, source: id, version, binaries: { [need.name]: join(folder, need.name) } };
    },
    async offer(needs): Promise<Offer | null> {
      const covers = needs.filter((n) => adds[n.name] && satisfies(adds[n.name]!, n.version)).map((n) => n.name);
      return covers.length ? { source: id, covers, provider: ready() ? 'ready' : 'install', downloadBytes: 10, build: 'none' } : null;
    },
    async supply(needs) {
      calls.supply.push(needs.map((n) => n.name));
      await new Promise((r) => setTimeout(r, 5));
      for (const need of needs) { tools[need.name] = adds[need.name]!; make(need.name); }
    },
  };
  return { source: s, calls, folder };
}

function provider(phase: EnvironmentStatus['phase'], onInstall: () => void = () => undefined, declined = false) {
  let current = phase;
  const installs = { count: 0 };
  const p: EnvironmentProvider = {
    id: 'nix',
    status: async () => ({ provider: 'nix', phase: current, reason: null, version: null, approval: true }),
    install: async () => { installs.count++; if (declined) throw new EnvironmentDeclined(); current = 'ready'; onInstall(); },
    repair: async () => undefined,
  };
  return { service: new EnvironmentService(p), installs };
}

const manager = (sources: ToolSource[], service: EnvironmentService | null = null) =>
  new EnvironmentManager({ sources, store: new EnvironmentStore(join(dir, 'environments'), { graceMs: 0 }), provider: service, pollMs: 1 });

describe('EnvironmentManager.prepare', () => {
  it('needs nothing: an empty environment, no source asked to supply, the provider untouched', async () => {
    const nix = source('nix', {}, { node: '24.22.1' });
    const p = provider('missing');
    const { bin } = await manager([source('host', {}).source, nix.source], p.service).prepare('project:p1', { tools: [], services: [] }, { cwd: join(dir, 'repo') });
    expect(nix.calls.supply).toEqual([]);
    expect(p.installs.count).toBe(0);
    expect(bin).toBe(join(dir, 'environments', 'owners', 'project-p1', 'bin'));
  });

  it('uses the machine and installs nothing when it fits', async () => {
    const host = source('host', { node: '24.22.1' });
    const nix = source('nix', {}, { node: '24.22.1' });
    const { bin } = await manager([host.source, nix.source]).prepare('project:p1', { tools: [{ name: 'node', version: '24' }], services: [] }, { cwd: dir });
    expect(nix.calls.supply).toEqual([]);
    expect(readlinkSync(join(bin, 'node'))).toBe(join(host.folder, 'node'));
  });

  it('supplies only the gap, then links both', async () => {
    const host = source('host', { node: '24.22.1' });
    const nix = source('nix', {}, { php: '8.4.27', node: '24.22.1' });
    const { bin, resolution } = await manager([host.source, nix.source]).prepare('task:w1', { tools: [{ name: 'node', version: '24' }, { name: 'php', version: '>=8.3' }], services: [] }, { cwd: dir });
    expect(nix.calls.supply).toEqual([['php']]);
    expect(resolution.matches.map((m) => [m.name, m.source])).toEqual([['node', 'host'], ['php', 'nix']]);
    expect(realpathSync(join(bin, 'php'))).toBe(realpathSync(join(nix.folder, 'php')));
  });

  it('installs the provider first when the gap needs it, with one OS approval', async () => {
    let ready = false;
    const nix = source('nix', {}, { hello: '2.12.3' }, () => ready);
    const p = provider('missing', () => { ready = true; });
    await manager([source('host', {}).source, nix.source], p.service).prepare('task:w1', { tools: [{ name: 'hello' }], services: [] }, { cwd: dir });
    expect(p.installs.count).toBe(1);
    expect(nix.calls.supply).toEqual([['hello']]);
  });

  it('stops without installing anything when the approval is not given', async () => {
    const nix = source('nix', {}, { hello: '2.12.3' }, () => false);
    const p = provider('missing', () => undefined, true);
    const error = await manager([source('host', {}).source, nix.source], p.service).prepare('task:w1', { tools: [{ name: 'hello' }], services: [] }, { cwd: dir }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DomainError);
    expect(nix.calls.supply).toEqual([]);
  });

  it('names what nothing can provide and installs nothing', async () => {
    const nix = source('nix', {}, { node: '24.22.1' });
    const p = provider('missing');
    const error = await manager([source('host', {}).source, nix.source], p.service).prepare('task:w1', { tools: [{ name: 'node' }, { name: 'php', version: '5.6' }], services: [] }, { cwd: dir }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DomainError);
    expect((error as DomainError).message).toContain('php');
    expect(nix.calls.supply).toEqual([]);
    expect(p.installs.count).toBe(0);
  });

  it('installs the provider for what it knows, then checks the rest; never for unchecked names alone', async () => {
    let ready = false;
    const nix = source('nix', {}, { node: '24.22.1', ffmpeg: '8.1.3' }, () => ready);
    const offer = nix.source.offer.bind(nix.source);
    nix.source.offer = async (needs) => {
      const o = await offer(needs);
      if (ready || !o) return o;
      // Before it is installed it can vouch only for names it knows without looking up.
      const known = o.covers.filter((name) => name === 'node');
      return known.length ? { ...o, covers: known, unverified: o.covers.filter((name) => name !== 'node') } : null;
    };
    const p = provider('missing', () => { ready = true; });
    await manager([source('host', {}).source, nix.source], p.service).prepare('task:w1', { tools: [{ name: 'node' }, { name: 'ffmpeg' }], services: [] }, { cwd: dir });
    expect(p.installs.count).toBe(1);
    expect(nix.calls.supply).toEqual([['node', 'ffmpeg']]);
    const lone = provider('missing');
    const error = await manager([source('host', {}).source, nix.source], lone.service).prepare('task:w2', { tools: [{ name: 'ffmpg' }], services: [] }, { cwd: dir }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DomainError);
    expect(lone.installs.count).toBe(0);
  });

  it('builds equal needs once for two owners at the same time', async () => {
    const nix = source('nix', {}, { php: '8.4.27' });
    const m = manager([source('host', {}).source, nix.source]);
    const needs = { tools: [{ name: 'php', version: '8.4' }], services: [] };
    const [a, b] = await Promise.all([m.prepare('project:p1', needs, { cwd: join(dir, 'repo') }), m.prepare('task:w1', needs, { cwd: join(dir, 'wt') })]);
    expect(nix.calls.supply).toEqual([['php']]);
    expect(a.resolution.key).toBe(b.resolution.key);
  });

  it('knows which bin folder belongs to a folder it prepared', async () => {
    const m = manager([source('host', { node: '24.22.1' }).source]);
    mkdirSync(join(dir, 'wt'));
    const { bin } = await m.prepare('task:w1', { tools: [{ name: 'node' }], services: [] }, { cwd: join(dir, 'wt') });
    expect(m.binForCwd(join(dir, 'wt'))).toBe(bin);
    expect(m.binForCwd(join(dir, 'elsewhere'))).toBeNull();
  });
});

describe('EnvironmentManager jobs', () => {
  it('runs a prepare in the background and keeps one job per owner', async () => {
    const nix = source('nix', {}, { php: '8.4.27' });
    const m = manager([source('host', {}).source, nix.source]);
    const needs = { tools: [{ name: 'php' }], services: [] };
    const job = m.start('task:w1', needs, dir);
    expect(m.start('task:w1', needs, dir)).toBe(job);
    for (let i = 0; i < 200 && m.job(job.id)?.state === 'running'; i++) await new Promise((r) => setTimeout(r, 2));
    expect(m.job(job.id)).toMatchObject({ state: 'done', summary: { matches: [{ name: 'php', source: 'nix', version: '8.4.27' }], gap: [], unsatisfiable: [] } });
  });
});

describe('EnvironmentManager cleanup', () => {
  it('lets a finished task go: its environment is collected, the main one and every program stay, and each source drops what nothing reaches', async () => {
    const host = source('host', { node: '24.22.1', php: '8.4.27' });
    const seen: string[][] = [];
    const tracked: ToolSource = { ...host.source, collect: async (inUse) => { seen.push([...inUse].sort()); return []; } };
    const m = manager([tracked]);
    await m.prepare('project:p1', { tools: [{ name: 'node' }], services: [] }, { cwd: join(dir, 'repo') });
    const task = await m.prepare('task:w1', { tools: [{ name: 'php' }], services: [] }, { cwd: join(dir, 'wt') });
    const store = new EnvironmentStore(join(dir, 'environments'));
    expect(store.keys()).toHaveLength(2);
    expect(await m.release('task:w1')).toEqual([task.resolution.key]);
    expect(store.keys()).toHaveLength(1);
    expect(seen.at(-1)).toEqual([join(host.folder, 'node')]);
  });

  it('waits with collecting until no prepare is in flight, so a new environment is never taken away before its owner links it', async () => {
    const nix = source('nix', {}, { php: '8.4.27' });
    const m = manager([source('host', {}).source, nix.source]);
    const preparing = m.prepare('task:w2', { tools: [{ name: 'php' }], services: [] }, { cwd: join(dir, 'wt2') });
    const collected = m.collect();
    const { resolution } = await preparing;
    await collected;
    expect(new EnvironmentStore(join(dir, 'environments')).keys()).toEqual([resolution.key]);
  });
});
