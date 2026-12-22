import { afterEach, expect, it, vi } from 'vitest';
import { cortexAgent } from '../src/chat.ts';
import { ScriptedBackend, runWithWarmSessionFallback, type ExecutionRequest } from '../src/execution/backend.ts';
import { DEFAULT_ENGINE, walkEngines } from '../src/engines.ts';
import { chooseCli } from '../src/mcpReadme.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRuntime, scratchDir } from './helpers.ts';

const runtimes: Runtime[] = [];
afterEach(() => { for (const rt of runtimes.splice(0)) rt.close(); });
function setup(script = async (_request: ExecutionRequest) => ({ answer: 'Checked' })) {
  const dir = scratchDir();
  const inner = new ScriptedBackend({ script });
  const rt = makeRuntime(dir, {}, { backend: inner,
    mcpFetch: async () => new Response('# Package\nInstall using npx example-mcp'),
  });
  runtimes.push(rt);
  return { dir, inner, rt };
}
const request = (cwd: string, provider: 'claude-code' | 'codex' | 'antigravity'): ExecutionRequest => ({
  agent: cortexAgent(provider), model: null, cwd, mode: 'read_only', role: 'lead', phase: 'chat',
  prompt: 'Check the package configuration without changing it.', signal: new AbortController().signal,
});

it.each(['claude-code', 'codex', 'antigravity'] as const)('refuses direct dispatch to paused %s without inventing a CLI failure', async provider => {
  const { dir, inner, rt } = setup();
  rt.monitor.setPaused(provider, true, 'person');
  const result = await rt.backend.run(request(dir, provider));
  expect(result).toMatchObject({ ok: false, processStarted: false, cancelled: false, errorClass: 'provider_unavailable' });
  expect(inner.calls).toHaveLength(0);
  rt.monitor.recordOutcome(provider, result, 'test');
  rt.monitor.setPaused(provider, false, 'person');
  expect(rt.monitor.isAvailable(provider)).toBe(true);
  expect((await rt.backend.run(request(dir, provider))).ok).toBe(true);
  expect(inner.calls).toHaveLength(1);
});

it('allows a soft quota warning but refuses a hard hold at dispatch', async () => {
  const { dir, inner, rt } = setup();
  const observation = { provider: 'codex' as const, window: 'primary', usedPercent: 85, source: 'test',
    observedAt: new Date().toISOString(), resetsAt: new Date(Date.now() + 3600000).toISOString() };
  rt.monitor.recordQuota([observation], null);
  expect(rt.monitor.softLimited('codex')).toBe(true);
  expect((await rt.backend.run(request(dir, 'codex'))).ok).toBe(true);
  rt.monitor.recordQuota([{ ...observation, usedPercent: 100 }], null);
  expect((await rt.backend.run(request(dir, 'codex'))).ok).toBe(false);
  expect(inner.calls).toHaveLength(1);
});

it('finishes an already admitted run while closing admission to new work', async () => {
  let finish!: () => void;
  const ready = new Promise<void>(resolve => { finish = resolve; });
  const { dir, inner, rt } = setup(async req => { await ready; expect(req.signal.aborted).toBe(false); return { answer: 'Finished' }; });
  const active = rt.backend.run(request(dir, 'codex'));
  await vi.waitFor(() => expect(inner.calls).toHaveLength(1));
  rt.monitor.setPaused('codex', true, 'person');
  const denied = rt.backend.run(request(dir, 'codex'));
  finish();
  expect((await denied).ok).toBe(false);
  expect(inner.calls).toHaveLength(1);
  expect((await active).ok).toBe(true);
});

it('uses the available provider for the runtime README helper and starts nothing when all are paused', async () => {
  const { dir, inner, rt } = setup(async () => ({ answer: JSON.stringify({ name: 'example', description: 'Package', kind: 'local', command: 'npx', args: [{ value: 'example-mcp', secret: false }], env: [] }) }));
  rt.monitor.setPaused('claude-code', true, 'person');
  rt.monitor.setPaused('antigravity', true, 'person');
  expect(await rt.mcpFill.readme('https://github.com/example/package', dir)).toHaveProperty('spec');
  expect(inner.calls.map(call => call.agent.provider)).toEqual(['codex']);
  rt.monitor.setPaused('codex', true, 'person');
  expect(await rt.mcpFill.readme('https://github.com/example/package', dir)).toEqual({ error: 'no_cli' });
  expect(inner.calls).toHaveLength(1);
});

it.each([false, true])('respects a pause arriving after selection without overriding a pin (%s)', async pinned => {
  const { dir, inner, rt } = setup();
  const agent = cortexAgent('claude-code');
  const chain = pinned ? [DEFAULT_ENGINE['claude-code']] : [DEFAULT_ENGINE['claude-code'], DEFAULT_ENGINE.codex];
  const walk = await walkEngines({ gate: rt.engines, providers: rt.providers }, agent, chain, {
    pinned,
    prepare: async runsAs => {
      if (runsAs.provider === 'claude-code') rt.monitor.setPaused('claude-code', true, 'person');
      return model => rt.backend.run({ ...request(dir, runsAs.provider), agent: runsAs, model });
    },
  });
  expect(inner.calls.map(call => call.agent.provider)).toEqual(pinned ? [] : ['codex']);
  expect(walk.ok).toBe(!pinned);
  if (pinned) expect(rt.engines.stopOf(chain, walk)).toMatchObject({ code: 'waiting_providers' });
  expect(rt.monitor.paused('claude-code')).toBe(true);
});

it('combines a utility capability restriction with scheduling admission', async () => {
  const { dir, rt } = setup();
  rt.monitor.setPaused('claude-code', true, 'person');
  const deps = { providers: rt.providers, cwd: dir, home: dir, available: (provider: string) => rt.monitor.isAvailable(provider) };
  // A helper limited to one CLI must not interpret that capability as permission to use a paused account.
  expect(await chooseCli(deps, provider => provider === 'claude-code')).toBeNull();
});

it('does not retry a scheduler refusal with a cold native session', async () => {
  const { dir, rt } = setup();
  rt.monitor.setPaused('codex', true, 'person');
  const run = vi.fn(rt.backend.run);
  const result = await runWithWarmSessionFallback(run, { ...request(dir, 'codex'), resumeSessionId: 'original', fallbackPrompt: 'Standalone work' });
  expect(result).toMatchObject({ ok: false, errorClass: 'provider_unavailable', processStarted: false });
  expect(run).toHaveBeenCalledTimes(1);
});
