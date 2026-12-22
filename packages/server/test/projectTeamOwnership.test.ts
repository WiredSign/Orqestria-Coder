/**
 * Who changed a project's team (AGENTS.md, "Universal mechanisms, not cases"): an agent the person turned off stays off
 * whatever automation wants, and an agent made for one project does not join the others by itself.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string;
let rt: Runtime;
let first: string;
let second: string;
const active = (projectId: string) => rt.agents.listForProject(projectId).map((agent) => agent.name);

beforeEach(async () => {
  dir = scratchDir();
  rt = makeRuntime(dir);
  first = (await rt.projects.register({ repoPath: await makeRepo(dir) }, 't')).id;
  second = (await rt.projects.register({ repoPath: await makeRepo(dir, 'other') }, 't')).id;
});
afterEach(() => { rt.close(); cleanup(dir); });

describe('a project team', () => {
  it('lets a lead staff an agent the system left off, never one the person turned off', () => {
    const left = rt.agents.create({ name: 'Left', role: 'Analyst', provider: 'codex' }, 't');
    const refused = rt.agents.create({ name: 'Refused', role: 'Analyst', provider: 'codex' }, 't');
    rt.agents.deactivateInProject(first, left.id, 'system', { bySystem: true });
    rt.agents.deactivateInProject(first, refused.id, 'person');
    expect(rt.agents.staffInProject(first, [left.id, refused.id], 'agent:lead')).toEqual({ activated: [left.id], keptOff: [refused.id] });
    expect(active(first)).toContain('Left');
    expect(active(first)).not.toContain('Refused');
  });

  it('makes a system off the person\'s once the person turns the agent off themselves', () => {
    const agent = rt.agents.create({ name: 'Swing', role: 'Analyst', provider: 'codex' }, 't');
    rt.agents.deactivateInProject(first, agent.id, 'system', { bySystem: true });
    rt.agents.deactivateInProject(first, agent.id, 'person');
    expect(rt.agents.staffInProject(first, [agent.id], 'agent:lead')).toEqual({ activated: [], keptOff: [agent.id] });
  });

  it('lets the person turn on what they turned off', () => {
    const agent = rt.agents.create({ name: 'Back', role: 'Analyst', provider: 'codex' }, 't');
    rt.agents.deactivateInProject(first, agent.id, 'person');
    rt.agents.activateInProject(first, [agent.id], 'person');
    rt.agents.deactivateInProject(first, agent.id, 'system', { bySystem: true });
    expect(rt.agents.staffInProject(first, [agent.id], 'agent:lead')).toEqual({ activated: [agent.id], keptOff: [] });
  });

  it('keeps an agent made for one project out of the others, where a lead may still staff it', () => {
    const made = rt.agents.create({ name: 'Made', role: 'Data engineer', provider: 'codex' }, 't');
    rt.agents.keepToProject(made.id, first, 'system');
    expect(active(first)).toContain('Made');
    expect(active(second)).not.toContain('Made');
    expect(rt.agents.staffInProject(second, [made.id], 'agent:lead').activated).toEqual([made.id]);
  });

  it('keeps an agent no project asked for out of every project', () => {
    const shipped = rt.agents.create({ name: 'Shipped', role: 'Game designer', provider: 'codex' }, 't');
    rt.agents.keepToProject(shipped.id, null, 'system');
    expect(active(first)).not.toContain('Shipped');
    expect(active(second)).not.toContain('Shipped');
  });
});
