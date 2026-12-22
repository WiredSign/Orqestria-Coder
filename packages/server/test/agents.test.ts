import { afterEach, describe, expect, it } from 'vitest';
import { adapters, type ProviderId } from '@orqestria/providers';
import { checkAgentEffort } from '../src/agentEffort.ts';
import { agentRoleKinds, patched, type Agent } from '../src/agents.ts';
import { DomainError } from '../src/errors.ts';
import { asEngineAgent, configuredEngines, DEFAULT_ENGINE, defaultFallbackEngines, engineChain, type Engine } from '../src/engines.ts';
import { migrations } from '../src/migrations.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
let rt: Runtime | undefined;
afterEach(() => {
  rt?.close();
  rt = undefined;
  if (dir) cleanup(dir);
  dir = undefined;
});

function setup(): Runtime {
  dir = scratchDir();
  rt = makeRuntime(dir);
  return rt;
}

const CODEX_ASTRA: Engine = { provider: 'codex', model: 'astra', effort: 'high' };
const AGY_ARGON: Engine = { provider: 'antigravity', model: 'argon', effort: 'high' };

describe('an agent\'s fallback engines', () => {
  it('stores the engines in order and reads them back', () => {
    const { agents } = setup();
    const created = agents.create({ name: 'Leo', role: 'Developer', provider: 'claude-code', fallbackEngines: [CODEX_ASTRA, AGY_ARGON] }, 'test');
    expect(created.fallbackEngines).toEqual([CODEX_ASTRA, AGY_ARGON]);
    expect(agents.get(created.id).fallbackEngines).toEqual([CODEX_ASTRA, AGY_ARGON]);
    expect(agents.list().map((a) => a.fallbackEngines)).toEqual([[CODEX_ASTRA, AGY_ARGON]]);
  });

  it('has none unless the agent is given some', () => {
    const { agents } = setup();
    expect(agents.create({ name: 'Leo', role: 'Developer', provider: 'claude-code' }, 'test').fallbackEngines).toEqual([]);
    expect(agents.cortex().fallbackEngines).toEqual([]);
  });

  it('is replaced by an update, and kept by one that names none', () => {
    const { agents } = setup();
    const leo = agents.create({ name: 'Leo', role: 'Developer', provider: 'claude-code', fallbackEngines: [CODEX_ASTRA] }, 'test');
    const swapped = agents.update(leo.id, { fallbackEngines: [AGY_ARGON, { provider: 'codex', model: null, effort: null }] }, 'test');
    expect(swapped.fallbackEngines).toEqual([AGY_ARGON, { provider: 'codex', model: null, effort: null }]);
    expect(agents.update(leo.id, { role: 'Lead developer' }, 'test').fallbackEngines).toEqual(swapped.fallbackEngines);
    expect(agents.update(leo.id, { fallbackEngines: [] }, 'test').fallbackEngines).toEqual([]);
    expect(agents.get(leo.id).fallbackEngines).toEqual([]);
  });

  it('keeps the effort level of an Antigravity agent', () => {
    const { agents } = setup();
    const nova = agents.create({ name: 'Nova', role: 'Reviewer', provider: 'antigravity', preferredModel: 'argon', preferredEffort: 'high' }, 'test');
    expect(nova.preferredEffort).toBe('high');
    expect(agents.update(nova.id, { role: 'QA reviewer' }, 'test').preferredEffort).toBe('high');
    expect(agents.update(nova.id, { preferredEffort: 'low' }, 'test').preferredEffort).toBe('low');
    // The level belongs to its CLI: a change of CLI that names none drops it.
    expect(agents.update(nova.id, { provider: 'codex' }, 'test').preferredEffort).toBeNull();
  });

  it('applies a patch the way the update stores it', () => {
    const { agents } = setup();
    const leo = agents.create({ name: 'Leo', role: 'Developer', provider: 'claude-code', fallbackEngines: [CODEX_ASTRA] }, 'test');
    expect(patched(leo, { fallbackEngines: [AGY_ARGON] }).fallbackEngines).toEqual([AGY_ARGON]);
    expect(patched(leo, { preferredEffort: 'high' }).fallbackEngines).toEqual([CODEX_ASTRA]);
  });
});

describe('an agent\'s role kinds', () => {
  it('stores the kinds whoever made it gave, and an explicit list, even an empty one, wins over the shipped role\'s', () => {
    const { agents } = setup();
    const own = agents.create({ name: 'Ada', role: 'Programadora backend', provider: 'codex', roleKinds: ['developer', 'generalist'] }, 'test');
    expect(agents.get(own.id).roleKinds).toEqual(['developer', 'generalist']);
    expect(agentRoleKinds(own)).toEqual(['developer', 'generalist']);
    const shipped = agents.create({ name: 'Leo', role: 'Backend developer, developer', provider: 'claude-code' }, 'test');
    expect(shipped.roleKinds).toBeNull();
    expect(agentRoleKinds(shipped)).toEqual(['developer', 'generalist']);
    const cleared = agents.update(shipped.id, { roleKinds: [] }, 'person');
    expect(cleared.roleKinds).toEqual([]);
    expect(agentRoleKinds(cleared)).toEqual([]);
    // A change of something else keeps what was stored, null included.
    expect(agents.update(own.id, { active: false }, 'person').roleKinds).toEqual(['developer', 'generalist']);
    const other = agents.create({ name: 'Bo', role: 'Mi propio rol', provider: 'codex' }, 'test');
    expect(agents.update(other.id, { name: 'Bob' }, 'person').roleKinds).toBeNull();
    expect(agentRoleKinds(other)).toEqual([]);
  });

  it('adds an empty column for every agent that exists', () => {
    const { db } = setup();
    expect(migrations.map((migration) => migration.id)).toContain('0076_agent_role_kinds');
    expect(db.prepare('PRAGMA table_info(agents)').all().find((c) => (c as { name: string }).name === 'role_kinds')).toMatchObject({ type: 'TEXT', notnull: 0, dflt_value: null });
  });
});

describe('The agent_engines migration', () => {
  it('adds a column that is empty for every agent that exists, after the migrations before it', () => {
    const ids = migrations.map((migration) => migration.id);
    expect(ids).toContain('0061_agent_model_selection');
    expect(new Set(ids).size).toBe(ids.length);
    const { db } = setup();
    expect(db.prepare('PRAGMA table_info(agents)').all().find((c) => (c as { name: string }).name === 'fallback_engines'))
      .toMatchObject({ type: 'TEXT', notnull: 1, dflt_value: "'[]'" });
  });
});

describe('engines', () => {
  it('names the default engine of every CLI', () => {
    expect(DEFAULT_ENGINE).toEqual({
      'claude-code': { provider: 'claude-code', model: 'opus', effort: 'high' },
      codex: { provider: 'codex', model: 'astra', effort: 'high' },
      antigravity: { provider: 'antigravity', model: 'argon', effort: 'high' },
    });
  });

  it('falls back to the other two CLIs in the order Claude Code, Codex, Antigravity', () => {
    expect(defaultFallbackEngines('claude-code')).toEqual([CODEX_ASTRA, AGY_ARGON]);
    expect(defaultFallbackEngines('codex')).toEqual([{ provider: 'claude-code', model: 'opus', effort: 'high' }, AGY_ARGON]);
    expect(defaultFallbackEngines('antigravity')).toEqual([{ provider: 'claude-code', model: 'opus', effort: 'high' }, CODEX_ASTRA]);
  });

  it('hands out copies of the defaults', () => {
    defaultFallbackEngines('claude-code')[0]!.effort = 'low';
    expect(DEFAULT_ENGINE.codex.effort).toBe('high');
    expect(defaultFallbackEngines('claude-code')[0]).toEqual(CODEX_ASTRA);
  });

  const leo = (over: Partial<Agent> = {}): Agent => ({
    id: 'a1', name: 'Leo', role: 'Developer', persona: {}, avatarUrl: null, provider: 'claude-code', preferredModel: 'claude-opus-5-5',
    fallbackModels: ['sonnet'], fallbackEngines: [CODEX_ASTRA, AGY_ARGON], preferredEffort: 'xhigh', active: true, system: null, createdAt: '', updatedAt: '', ...over,
  });

  it('chains the primary engine first, then the fallback engines', () => {
    expect(engineChain(leo())).toEqual([{ provider: 'claude-code', model: 'claude-opus-5-5', effort: 'xhigh' }, CODEX_ASTRA, AGY_ARGON]);
  });

  it('chains the default engine of every other CLI for an agent without fallback engines of its own', () => {
    const solo = leo({ fallbackEngines: [], preferredModel: null, preferredEffort: null });
    expect(engineChain(solo)).toEqual([{ provider: 'claude-code', model: null, effort: null }, ...defaultFallbackEngines('claude-code')]);
    expect(configuredEngines(solo)).toEqual([{ provider: 'claude-code', model: null, effort: null }]);
  });

  it('shows an engine as the agent it makes the run use', () => {
    const agent = leo();
    expect(asEngineAgent(agent, { provider: 'claude-code', model: 'claude-opus-5-5', effort: 'xhigh' }, true)).toEqual({ ...agent, fallbackEngines: [] });
    expect(asEngineAgent(agent, CODEX_ASTRA, false)).toEqual({ ...agent, provider: 'codex', preferredModel: 'astra', preferredEffort: 'high', fallbackModels: [], fallbackEngines: [] });
  });
});

/** A CLI's model list as the adapter knows it, without running the CLI. */
const listing = (provider: ProviderId) => {
  const models = [...adapters[provider].knownModels];
  return { provider, models, options: adapters[provider].modelOptions(models), source: 'fallback' as const };
};
const models = async (provider: ProviderId) => listing(provider);

async function refusal(agent: Parameters<typeof checkAgentEffort>[0]): Promise<string | null> {
  try {
    await checkAgentEffort(agent, models);
    return null;
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    return (error as DomainError).message;
  }
}

describe('the effort of an agent and of its fallback engines', () => {
  it('lets an Antigravity agent name a level its model lists', async () => {
    expect(await refusal({ provider: 'antigravity', preferredModel: 'gemini-4-argon', preferredEffort: 'high' })).toBeNull();
    expect(await refusal({ provider: 'antigravity', preferredModel: 'gemini-4-argon', preferredEffort: 'ultra' })).toBe('Gemini 4 Argon takes no "ultra" effort (it takes low, medium, high)');
    // The CLI's default model: any level one of its models takes.
    expect(await refusal({ provider: 'antigravity', preferredModel: null, preferredEffort: 'low' })).toBeNull();
  });

  it('reads a family name as the newest version of that family', async () => {
    expect(await refusal({ provider: 'antigravity', preferredModel: 'argon', preferredEffort: 'low' })).toBeNull();
    expect(await refusal({ provider: 'antigravity', preferredModel: 'argon', preferredEffort: 'max' })).toBe('Gemini 4 Argon takes no "max" effort (it takes low, medium, high)');
    expect(await refusal({ provider: 'codex', preferredModel: 'astra', preferredEffort: 'high' })).toBeNull();
    expect(await refusal({ provider: 'codex', preferredModel: 'astra', preferredEffort: 'turbo' })).toMatch(/^gpt-6-astra takes no "turbo" effort/);
    expect(await refusal({ provider: 'claude-code', preferredModel: 'opus', preferredEffort: 'max' })).toBeNull();
  });

  it('checks every fallback engine against its own CLI', async () => {
    const primary = { provider: 'claude-code' as const, preferredModel: 'opus', preferredEffort: 'high' };
    expect(await refusal({ ...primary, fallbackEngines: [CODEX_ASTRA, AGY_ARGON] })).toBeNull();
    expect(await refusal({ ...primary, fallbackEngines: [{ provider: 'codex', model: 'astra', effort: null }, { provider: 'antigravity', model: null, effort: null }] })).toBeNull();
    // Claude Code takes xhigh and max; Antigravity's Argon does not.
    expect(await refusal({ ...primary, fallbackEngines: [CODEX_ASTRA, { provider: 'antigravity', model: 'argon', effort: 'xhigh' }] })).toBe('Gemini 4 Argon takes no "xhigh" effort (it takes low, medium, high)');
    expect(await refusal({ ...primary, fallbackEngines: [{ provider: 'codex', model: 'astra', effort: 'turbo' }] })).toMatch(/^gpt-6-astra takes no "turbo" effort/);
  });

  it('leaves an agent without engines to its own level', async () => {
    expect(await refusal({ provider: 'claude-code', preferredModel: 'opus', preferredEffort: null })).toBeNull();
    expect(await refusal({ provider: 'claude-code', preferredModel: 'opus', preferredEffort: 'ultra' })).toMatch(/takes no "ultra" effort/);
  });
});


describe('agent deletion', () => {
  it('removes the agent from the team while retaining an inactive historical identity', () => {
    const { agents } = setup();
    const leo = agents.create({ name: 'Leo', role: 'Developer', provider: 'codex' }, 'test');
    agents.remove(leo.id, 'test');
    expect(agents.list()).toEqual([]);
    expect(agents.get(leo.id)).toMatchObject({ name: 'Leo', active: false });
    expect(() => agents.update(leo.id, { active: true }, 'test')).toThrow();
    agents.remove(leo.id, 'test');
    expect(agents.createdNames().has('Leo')).toBe(true);
  });
  it('protects the system agent', () => {
    const { agents } = setup();
    const cortex = agents.cortex();
    expect(() => agents.remove(cortex.id, 'test')).toThrow();
    expect(agents.get(cortex.id).active).toBe(true);
  });
});
