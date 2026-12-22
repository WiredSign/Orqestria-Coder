import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { seedDefaultTeam, seedMissingDefaultTeam } from '../src/defaultTeam.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRuntime, scratchDir } from './helpers.ts';

let rt: Runtime | undefined;
afterEach(() => { vi.restoreAllMocks(); rt?.close(); rt = undefined; });

async function installation() {
  const dir = scratchDir();
  const builtin = join(dir, 'builtin');
  mkdirSync(join(builtin, 'fixture'), { recursive: true });
  writeFileSync(join(builtin, 'fixture', 'SKILL.md'), '---\nname: fixture\ndescription: Synthetic team seeding fixture\n---\nKeep the team consistent.\n');
  rt = makeRuntime(dir, {}, { skillHomeDir: join(dir, 'skill-home'), builtinSkillDir: builtin });
  await rt.skills.discover('test');
  return rt;
}

for (const mode of ['initial', 'upgrade'] as const) {
  it(`rolls back the complete ${mode} team change when a later member cannot be created`, async () => {
    const runtime = await installation();
    if (mode === 'upgrade') runtime.agents.create({ name: 'Existing teammate', role: 'Database specialist', provider: 'codex' }, 'owner');
    const before = {
      agents: runtime.agents.list(),
      names: runtime.agents.createdNames(),
      events: runtime.events.readAfter({ after: 0, limit: 10_000 }),
      upgraded: runtime.settings.get('team.enginesUpgraded'),
    };
    const create = runtime.agents.create.bind(runtime.agents);
    let calls = 0;
    vi.spyOn(runtime.agents, 'create').mockImplementation((...args) => {
      if (++calls === 2) throw new Error('synthetic member failure');
      return create(...args);
    });
    expect(() => (mode === 'initial' ? seedDefaultTeam : seedMissingDefaultTeam)(runtime, 'test')).toThrow('synthetic member failure');
    expect(runtime.agents.list()).toEqual(before.agents);
    expect(runtime.agents.createdNames()).toEqual(before.names);
    expect(runtime.events.readAfter({ after: 0, limit: 10_000 })).toEqual(before.events);
    expect(runtime.settings.get('team.enginesUpgraded')).toEqual(before.upgraded);
  });
}
