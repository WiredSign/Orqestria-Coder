import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProbeResult } from '@orqestria/providers';
import { DEFAULT_ENGINE, walkEngines } from '../src/engines.ts';
import { chooseCli } from '../src/mcpReadme.ts';
import { cliReadiness, ProviderHealthService } from '../src/providerHealth.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, fakeListModels, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const fixtures: Array<{ rt: Runtime; dir: string }> = [];
afterEach(() => {
  for (const { rt, dir } of fixtures.splice(0)) {
    rt.close();
    cleanup(dir);
  }
});

function fixture(ttlMs = 0) {
  const dir = scratchDir();
  const states: Record<string, ProbeResult['auth']['state']> = { codex: 'error', 'claude-code': 'logged_in', antigravity: 'unknown' };
  const providers = new ProviderHealthService({ cwd: dir, ttlMs, listModelsFn: fakeListModels!, probeFn: async (adapter) => ({
    provider: adapter.id, installed: true, auth: { state: states[adapter.id]!, source: 'test', method: 'ChatGPT' },
  }) });
  // All database state is in memory; cleanup removes only this test's non-database files.
  const rt = makeRuntime(dir, { dbPath: ':memory:', supervisionIntervalMs: 0 }, { providers });
  fixtures.push({ rt, dir });
  return { rt, dir, states };
}

describe('provider authentication check failures', () => {
  it('writes the reason and what the CLI printed to the runtime log', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const providers = new ProviderHealthService({ cwd: process.cwd(), listModelsFn: fakeListModels!, probeFn: async (adapter) => ({
      provider: adapter.id, installed: true, auth: { state: 'error', source: 'test' }, error: `${adapter.id}: exit 1`, errorDetail: 'Permission denied',
    }) });
    await providers.get();
    expect(warn).toHaveBeenCalledWith('[providers] sign-in check failed: codex: exit 1; output: Permission denied');
    warn.mockRestore();
  });

  it('keeps failed checks distinct from signed out in readiness, setup and Cortex', async () => {
    const { rt } = fixture();
    const health = await rt.providers.get();
    expect.soft(cliReadiness(health, 'codex')).toBe('check_failed');
    expect.soft(await rt.setup.probe('codex')).toMatchObject({ installed: true, signedIn: false, authState: 'error' });
    expect.soft((await rt.chat.cortex()).candidates.find((c) => c.provider === 'codex')?.state).toBe('check_failed');
  });

  it('does not schedule an engine after a failed check or call it signed out', async () => {
    const { rt } = fixture();
    await rt.providers.get();
    expect(rt.engines.blockOf('codex')).toBe('check_failed');
    expect(rt.engines.usable([DEFAULT_ENGINE.codex])).toEqual([]);
  });

  it('keeps MCP snapshots and image availability honest after failed checks', async () => {
    const { rt, dir } = fixture();
    const project = await rt.projects.register({ name: 'Auth fixture', repoPath: await makeRepo(dir) }, 'test');
    expect.soft((await rt.mcp.snapshots(project.id)).codex.cli).toBe('check_failed');
    expect.soft((await rt.images.view()).state).toBe('check_failed');
    expect(rt.images.availableFor('codex')).toBe(false);
  });

  it('never selects a failed check as the fallback CLI for README extraction', async () => {
    const { rt, dir, states } = fixture();
    states['claude-code'] = 'error';
    states.antigravity = 'error';
    expect(await chooseCli({ providers: rt.providers, cwd: dir, home: dir })).toBeNull();
  });

  it('restores readiness after a successful recheck without another login', async () => {
    const { rt, states } = fixture();
    await rt.providers.get();
    states.codex = 'logged_in';
    expect(await rt.setup.probe('codex')).toMatchObject({ signedIn: true, authState: 'logged_in' });
    expect(cliReadiness(rt.providers.latest(), 'codex')).toBe('ok');
    expect(rt.engines.blockOf('codex')).toBeNull();
  });

  it('rechecks a failed check once before refusing a requested engine', async () => {
    const { rt, states } = fixture();
    await rt.providers.get();
    states.codex = 'logged_in';
    const agent = rt.agents.create({ name: 'Auth fixture', role: 'developer', provider: 'codex', fallbackEngines: [] }, 'test');
    const result = await walkEngines({ gate: rt.engines, providers: rt.providers }, agent, [DEFAULT_ENGINE.codex], {
      prepare: async () => async () => ({ ok: true, answer: 'fixture answer' }),
    });
    expect(result).toMatchObject({ ok: true, result: { answer: 'fixture answer' } });
  });

  it('skips MCP installation with a check error instead of claiming a missing login', async () => {
    const { rt, dir } = fixture();
    const project = await rt.projects.register({ name: 'Auth fixture', repoPath: await makeRepo(dir) }, 'test');
    const result = await rt.mcpInstall.install(project.id, {
      source: 'form', providers: ['codex'], spec: { name: 'fixture', kind: 'remote', url: 'https://example.com/mcp', headers: [] },
    }, 'test');
    expect(result).toEqual([{ provider: 'codex', outcome: 'skipped', reason: 'Could not check sign-in for Codex. Try the check again.' }]);
    expect(rt.mcpInstall.installs()).toEqual([]);
  });

  it('keeps a reply during a failed provider check and resumes it when the check recovers without another user message', async () => {
    const { rt, dir, states } = fixture();
    rt.chat.recover(); await rt.chat.idle();
    const project = await rt.projects.register({ name: 'Auth fixture', repoPath: await makeRepo(dir) }, 'test');
    const agent = rt.agents.create({ name: 'Auth fixture', role: 'developer', provider: 'codex', fallbackEngines: [{ provider: 'codex', model: 'astra', effort: 'high' }] }, 'test');
    await rt.providers.get();
    const sent = await rt.chat.send(project.id, { agentId: agent.id, message: 'Explain the fixture' }, 'test');
    await rt.chat.idle();
    expect(rt.chat.message(sent.messages[1]!.id)).toMatchObject({ status: 'waiting', waitProviders: [{ provider: 'codex', checkFailed: true }] });
    states.codex = 'logged_in';
    await rt.chat.supervise(); await rt.chat.idle();
    expect(rt.chat.message(sent.messages[1]!.id).status).toBe('done');
  });

  it('rechecks a cached authentication error when refreshing MCP integrations', async () => {
    const { rt, dir, states } = fixture(60_000);
    const project = await rt.projects.register({ name: 'Auth fixture', repoPath: await makeRepo(dir) }, 'test');
    expect((await rt.mcp.snapshots(project.id)).codex.cli).toBe('check_failed');
    states.codex = 'logged_in';
    expect((await rt.mcp.refresh(project.id, 'codex', 'test')).cli).toBe('ok');
  });
});
