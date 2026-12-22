import { existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Resolution } from '../src/environment/resolver.ts';
import { EnvironmentStore } from '../src/environment/store.ts';
import { cleanup, scratchDir } from './helpers.ts';

describe('EnvironmentStore', () => {
  let dir: string;
  let tools: string;
  let store: EnvironmentStore;
  beforeEach(() => {
    dir = scratchDir();
    tools = join(dir, 'tools');
    mkdirSync(tools);
    for (const name of ['node', 'npm', 'hello', 'hello2']) writeFileSync(join(tools, name), '#!/bin/sh\n');
    store = new EnvironmentStore(join(dir, 'environments'), { graceMs: 0 });
  });
  afterEach(() => cleanup(dir));

  const resolution = (key: string, binaries: Record<string, string>): Resolution => ({
    key, gap: [], offer: null, unsatisfiable: [],
    matches: [{ name: 'tool', source: 'host', version: '1.0.0', binaries }],
  });

  it('makes one link per program, pointing at what was resolved', async () => {
    const bin = await store.materialize(resolution('a1', { node: join(tools, 'node'), npm: join(tools, 'npm') }));
    expect(bin).toBe(join(dir, 'environments', 'a1', 'bin'));
    expect(readlinkSync(join(bin, 'node'))).toBe(join(tools, 'node'));
    expect(lstatSync(join(bin, 'npm')).isSymbolicLink()).toBe(true);
  });

  it('builds a key once, also when two callers ask at the same moment', async () => {
    const r = resolution('a1', { node: join(tools, 'node') });
    const [a, b] = await Promise.all([store.materialize(r), store.materialize(r)]);
    expect(a).toBe(b);
    expect(await store.materialize(r)).toBe(a);
    expect(store.keys()).toEqual(['a1']);
  });

  it('swaps an owner to a new environment in one step; a lookup through the stable path follows', async () => {
    await store.materialize(resolution('a1', { hello: join(tools, 'hello') }));
    await store.materialize(resolution('b2', { hello: join(tools, 'hello2') }));
    const stable = await store.link('task:w1', 'a1');
    expect(stable).toBe(store.binOf('task:w1'));
    expect(realpathSync(join(stable, 'hello'))).toBe(realpathSync(join(tools, 'hello')));
    await store.link('task:w1', 'b2');
    expect(realpathSync(join(stable, 'hello'))).toBe(realpathSync(join(tools, 'hello2')));
  });

  it('refuses an owner name that could leave the folder', async () => {
    await store.materialize(resolution('a1', { node: join(tools, 'node') }));
    await expect(store.link('../x', 'a1')).rejects.toThrow();
    await expect(store.link('project:a/b', 'a1')).rejects.toThrow();
  });

  it('collects only environments no owner uses, and never the programs they point at', async () => {
    await store.materialize(resolution('a1', { node: join(tools, 'node') }));
    await store.materialize(resolution('b2', { hello: join(tools, 'hello') }));
    await store.link('project:p1', 'a1');
    expect(await store.collect()).toEqual(['b2']);
    expect(store.keys()).toEqual(['a1']);
    expect(existsSync(join(tools, 'hello'))).toBe(true);
    expect(existsSync(join(tools, 'node'))).toBe(true);
  });

  it('keeps the generation an owner moved away from, so it can go back, and only that one', async () => {
    for (const key of ['a1', 'b2', 'c3']) await store.materialize(resolution(key, { hello: join(tools, 'hello') }));
    await store.link('task:w1', 'a1');
    await store.link('task:w1', 'b2');
    expect(await store.collect()).toEqual(['c3']);
    expect(store.keys()).toEqual(['a1', 'b2']);
    await store.materialize(resolution('c3', { hello: join(tools, 'hello2') }));
    await store.link('task:w1', 'c3');
    // b2 is the previous generation now; a1 is two moves back and goes.
    expect(await store.collect()).toEqual(['a1']);
  });

  it('lets an owner go: its links go, the environments it used are collected, the programs stay', async () => {
    await store.materialize(resolution('a1', { node: join(tools, 'node') }));
    await store.materialize(resolution('b2', { hello: join(tools, 'hello') }));
    await store.link('project:p1', 'a1');
    await store.link('task:w1', 'a1', join(dir, 'tree'));
    await store.link('task:w1', 'b2', join(dir, 'tree'));
    await store.release('task:w1');
    expect(existsSync(store.binOf('task:w1'))).toBe(false);
    expect(store.binForCwd(join(dir, 'tree'))).toBeNull();
    expect(await store.collect()).toEqual(['b2']);
    expect(store.keys()).toEqual(['a1']);
    expect(existsSync(join(tools, 'hello'))).toBe(true);
    // Letting go of an owner that has nothing is harmless.
    await store.release('task:none');
  });

  it('says which programs the kept environments still reach', async () => {
    await store.materialize(resolution('a1', { node: join(tools, 'node'), npm: join(tools, 'npm') }));
    await store.link('project:p1', 'a1');
    expect(store.targets().sort()).toEqual([join(tools, 'node'), join(tools, 'npm')]);
  });

  it('never collects an environment made within the grace period: another process may be linking it', async () => {
    const careful = new EnvironmentStore(join(dir, 'environments'));
    await careful.materialize(resolution('a1', { node: join(tools, 'node') }));
    expect(await careful.collect()).toEqual([]);
    expect(careful.keys()).toEqual(['a1']);
  });
});
