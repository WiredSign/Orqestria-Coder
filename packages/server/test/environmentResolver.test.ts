import { describe, expect, it } from 'vitest';
import { resolve } from '../src/environment/resolver.ts';
import type { ToolRequirement } from '../src/environment/requirements.ts';
import { satisfies } from '../src/environment/requirements.ts';
import type { Offer, ToolFound, ToolSource } from '../src/environment/source.ts';

/** A source that has the given tools (name → version, extensions) and, if `offers`, offers the rest. */
function fake(id: string, has: Record<string, { version: string; extensions?: string[] }>, offers: string[] | null = null) {
  const calls = { find: 0, offer: 0, supply: 0, offered: [] as string[][] };
  const source: ToolSource = {
    id,
    async find(need: ToolRequirement): Promise<ToolFound> {
      calls.find++;
      const tool = has[need.name];
      if (!tool) return { miss: 'not_found' };
      if (!satisfies(tool.version, need.version)) return { miss: 'version' };
      if (need.extensions?.some((e) => !tool.extensions?.includes(e))) return { miss: 'extension' };
      return { name: need.name, source: id, version: tool.version, binaries: { [need.name]: `/${id}/bin/${need.name}` } };
    },
    async offer(needs): Promise<Offer | null> {
      calls.offer++;
      calls.offered.push(needs.map((n) => n.name));
      if (!offers) return null;
      const covers = needs.map((n) => n.name).filter((n) => offers.includes(n));
      return covers.length ? { source: id, covers, provider: 'ready', downloadBytes: 1000, build: 'none' } : null;
    },
    async supply() { calls.supply++; },
  };
  return { source, calls };
}

describe('resolve', () => {
  it('does nothing for a project that needs nothing', async () => {
    const host = fake('host', {});
    const nix = fake('nix', {}, ['node']);
    const r = await resolve({ tools: [], services: [] }, [host.source, nix.source]);
    expect(r).toMatchObject({ matches: [], gap: [], offer: null, unsatisfiable: [] });
    expect(nix.calls.offer).toBe(0);
  });

  it('uses the machine when it fits and never asks Nix', async () => {
    const host = fake('host', { node: { version: '24.22.1' }, php: { version: '8.4.27', extensions: ['redis'] } });
    const nix = fake('nix', {}, ['node', 'php']);
    const r = await resolve({ tools: [{ name: 'node', version: '24' }, { name: 'php', version: '>=8.3', extensions: ['redis'] }], services: [] }, [host.source, nix.source]);
    expect(r.matches.map((m) => [m.name, m.source])).toEqual([['node', 'host'], ['php', 'host']]);
    expect(r.offer).toBeNull();
    expect(nix.calls.offer + nix.calls.find).toBe(0);
  });

  it('fills only the gap the machine leaves', async () => {
    const host = fake('host', { node: { version: '24.22.1' }, php: { version: '8.4.27', extensions: ['ctype'] } });
    const nix = fake('nix', {}, ['node', 'php']);
    const r = await resolve({ tools: [{ name: 'node', version: '24' }, { name: 'php', version: '>=8.3', extensions: ['redis'] }], services: [] }, [host.source, nix.source]);
    expect(r.matches.map((m) => [m.name, m.source])).toEqual([['node', 'host']]);
    expect(r.gap.map((n) => n.name)).toEqual(['php']);
    expect(nix.calls.offered).toEqual([['php']]);
    expect(r.offer?.covers).toEqual(['php']);
  });

  it('gives the same key for the same needs, another when a machine tool changes', async () => {
    const needs = { tools: [{ name: 'node', version: '>=22' }], services: [] };
    const a = await resolve(needs, [fake('host', { node: { version: '24.22.1' } }).source]);
    const b = await resolve({ tools: [...needs.tools], services: [] }, [fake('host', { node: { version: '24.22.1' } }).source]);
    expect(a.key).toBe(b.key);
    const upgraded = await resolve(needs, [fake('host', { node: { version: '26.13.0' } }).source]);
    expect(upgraded.key).not.toBe(a.key);
  });

  it('names what nothing can satisfy and still resolves the rest', async () => {
    const host = fake('host', { node: { version: '24.22.1' } });
    const nix = fake('nix', {}, ['valkey']);
    const r = await resolve({ tools: [{ name: 'node' }, { name: 'php', version: '5.6' }], services: [{ id: 'cache', type: 'valkey' }] }, [host.source, nix.source]);
    expect(r.matches.map((m) => m.name)).toEqual(['node']);
    expect(r.offer?.covers).toEqual(['valkey']);
    expect(r.unsatisfiable).toEqual([{ need: { name: 'php', version: '5.6' }, reason: 'not_found' }]);
  });

  it('reports the most telling reason a need was missed', async () => {
    const host = fake('host', { php: { version: '8.4.27', extensions: [] } });
    const r = await resolve({ tools: [{ name: 'php', extensions: ['redis'] }, { name: 'python', version: '3.12' }], services: [] }, [host.source]);
    expect(r.unsatisfiable.map((u) => [u.need.name, u.reason])).toEqual([['php', 'extension'], ['python', 'not_found']]);
  });

  it('says a name could only be checked once a source is installed', async () => {
    const nix: ToolSource = { id: 'nix', find: async () => ({ miss: 'not_found' }), supply: async () => undefined,
      offer: async (needs) => ({ source: 'nix', covers: needs.filter((n) => n.name === 'node').map((n) => n.name), provider: 'install', downloadBytes: null, build: 'none', unverified: needs.filter((n) => n.name !== 'node').map((n) => n.name) }) };
    const r = await resolve({ tools: [{ name: 'node' }, { name: 'ffmpg' }], services: [] }, [fake('host', {}).source, nix]);
    expect(r.offer?.covers).toEqual(['node']);
    expect(r.unsatisfiable).toEqual([{ need: { name: 'ffmpg' }, reason: 'unverified' }]);
  });

  it('never supplies anything', async () => {
    const host = fake('host', {});
    const nix = fake('nix', {}, ['node']);
    await resolve({ tools: [{ name: 'node' }], services: [] }, [host.source, nix.source]);
    expect(host.calls.supply + nix.calls.supply).toBe(0);
  });
});
