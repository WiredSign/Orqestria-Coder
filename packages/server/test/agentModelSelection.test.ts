import { afterEach, describe, expect, it } from 'vitest';
import { patched } from '../src/agents.ts';
import { checkAgentEffort } from '../src/agentEffort.ts';
import { DEFAULT_TEAM, seedDefaultMember } from '../src/defaultTeam.ts';
import { builtinAgentProfile } from '../src/catalog/builtins.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRuntime, scratchDir } from './helpers.ts';

const runtimes: Runtime[] = [];
afterEach(() => { for (const rt of runtimes.splice(0)) rt.close(); });
const setup = () => { const rt = makeRuntime(scratchDir()); runtimes.push(rt); return rt; };

describe('durable agent model selection', () => {
  it('new shipped agents and portable profiles start automatic without changing an existing agent', () => {
    const rt = setup();
    const member = DEFAULT_TEAM.find((entry) => entry.name === 'Orion')!;
    const agent = seedDefaultMember(rt, member, 'test');
    expect(agent.modelSelection).toBe('auto');
    expect(builtinAgentProfile(member).modelSelection).toBe('auto');
    rt.agents.update(agent.id, { modelSelection: 'manual' }, 'test');
    expect(rt.agents.get(agent.id).modelSelection).toBe('manual');
  });
  it('defaults an unconfigured new agent to automatic and preserves an existing explicit engine configuration', () => {
    const { agents } = setup();
    expect(agents.create({ name: 'New', role: 'Developer', provider: 'codex' }, 'test').modelSelection).toBe('auto');
    const old = agents.create({ name: 'Configured', role: 'Developer', provider: 'codex', preferredModel: 'astra' }, 'test');
    expect(old.modelSelection).toBeNull();
    expect(agents.update(old.id, { role: 'Lead' }, 'test').modelSelection).toBeNull();
  });

  it('persists the mode without losing model, fallback or effort settings when toggled', () => {
    const { agents } = setup();
    const agent = agents.create({ name: 'Orion', role: 'Lead', provider: 'claude-code', modelSelection: 'manual', preferredModel: 'sonnet', preferredEffort: 'high', fallbackModels: ['haiku'] }, 'test');
    for (const modelSelection of ['auto', 'light', 'balanced', 'strong', 'manual'] as const) {
      agents.update(agent.id, { modelSelection }, 'test');
      expect(agents.get(agent.id)).toMatchObject({ modelSelection, preferredModel: 'sonnet', preferredEffort: 'high', fallbackModels: ['haiku'] });
    }
    expect(patched(agents.get(agent.id), { name: 'Renamed' }).modelSelection).toBe('manual');
  });

  it('a pre-policy database row retains its configuration without silently enabling automatic routing', () => {
    const { agents, db } = setup();
    const agent = agents.create({ name: 'Existing', role: 'Lead', provider: 'claude-code', preferredModel: 'opus' }, 'test');
    expect(db.prepare('SELECT model_selection FROM agents WHERE id = ?').get(agent.id)).toEqual({ model_selection: null });
    expect(agents.get(agent.id)).toMatchObject({ modelSelection: null, preferredModel: 'opus' });
  });
  it('honours an older client explicitly changing the model on an automatic agent', () => {
    const { agents } = setup();
    const agent = agents.create({ name: 'Adaptive', role: 'Developer', provider: 'codex' }, 'test');
    expect(agents.update(agent.id, { preferredModel: 'gpt-6-astra' }, 'test')).toMatchObject({ preferredModel: 'gpt-6-astra', modelSelection: 'manual' });
  });
  it('keeps the policy when an older editor resubmits the unchanged saved model', () => {
    const { agents } = setup();
    const agent = agents.create({ name: 'Adaptive', role: 'Developer', provider: 'claude-code', preferredModel: 'opus', modelSelection: 'auto' }, 'test');
    expect(agents.update(agent.id, { name: 'Renamed', preferredModel: 'opus' }, 'test')).toMatchObject({ name: 'Renamed', modelSelection: 'auto' });
    agents.update(agent.id, { modelSelection: 'light' }, 'test');
    expect(agents.update(agent.id, { preferredModel: 'opus' }, 'test').modelSelection).toBe('light');
  });
});

describe('manual model admission', () => {
  const agent = { provider: 'codex' as const, modelSelection: 'manual' as const, preferredModel: 'supported', preferredEffort: null };
  const live = async () => ({ models: ['supported'], options: [{ id: 'supported', label: 'Supported', efforts: [], defaultEffort: null }], source: 'live' as const });
  it('rejects a model missing from the live catalog with an alternative', async () => {
    await expect(checkAgentEffort({ ...agent, preferredModel: 'absent' }, live)).rejects.toMatchObject({ code: 'validation_error' });
    await expect(checkAgentEffort({ ...agent, preferredModel: 'absent' }, live)).rejects.toThrow(/supported/);
  });
  it('does not call a static catalog account availability and requires a concrete selection', async () => {
    await expect(checkAgentEffort(agent, async () => ({ ...await live(), source: 'fallback' as const }))).rejects.toMatchObject({ code: 'validation_error' });
    await expect(checkAgentEffort({ ...agent, preferredModel: null }, live)).rejects.toMatchObject({ code: 'validation_error' });
  });
  it('admits the live-listed model and keeps inactive stored effort when switching to automatic', async () => {
    await expect(checkAgentEffort(agent, live)).resolves.toBeUndefined();
    await expect(checkAgentEffort({ ...agent, modelSelection: 'auto', preferredEffort: 'high' }, live)).resolves.toBeUndefined();
  });
  it('rejects a manual Antigravity effort that contradicts its exact variant before saving', async () => {
    const model = 'gemini-3.8-flash';
    const agy = { provider: 'antigravity' as const, modelSelection: 'manual' as const, preferredModel: `${model}-high` };
    const catalog = async () => ({ source: 'live' as const, models: [`${model}-low`, `${model}-high`],
      options: [{ id: model, label: 'Gemini Flash', efforts: ['low', 'high'], defaultEffort: 'low' }] });
    await expect(checkAgentEffort({ ...agy, preferredEffort: 'low' }, catalog)).rejects.toMatchObject({ code: 'validation_error' });
    for (const preferredEffort of ['high', null]) await expect(checkAgentEffort({ ...agy, preferredEffort }, catalog)).resolves.toBeUndefined();
    await expect(checkAgentEffort({ ...agy, preferredModel: model, preferredEffort: 'low' }, catalog)).resolves.toBeUndefined();
  });
});
