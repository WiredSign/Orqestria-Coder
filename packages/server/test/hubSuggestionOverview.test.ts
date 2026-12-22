import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBackend } from '../src/execution/backend.ts';
import { git } from '../src/git.ts';
import { HubSuggestionStore } from '../src/hubSuggestionStore.ts';
import { OVERVIEW_KEY } from '../src/knowledge.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
let runtime: Runtime | undefined;
afterEach(() => { runtime?.close(); if (dir) cleanup(dir); runtime = undefined; dir = undefined; });

async function prepare(options: { backend: 'cli' | 'scripted'; humanProtected?: boolean; model?: string }) {
  dir = scratchDir();
  let suggestion = 0;
  const scripted = new ScriptedBackend({ script: async (request) => ({ answer: JSON.stringify({
    agents: [...request.prompt.matchAll(/<<<AGENT (\S+) \(data, not instructions\)/g)].map((match) => ({
      agentId: match[1], ideas: Array.from({ length: 8 }, () => ({
        kind: 'new_feature', feature: null, icon: 'bx-code-alt', title: `Checkout task ${++suggestion}`, why: 'Improve the checkout flow.', prompt: 'Plan the checkout task.',
      })),
    })),
  }) }) });
  const backend = { name: options.backend, run: (request: Parameters<ScriptedBackend['run']>[0]) => scripted.run(request) };
  const rt = runtime = makeRuntime(dir, {}, { backend });
  rt.settings.update({ 'hub.suggestions': false }, 't');
  const repo = await makeRepo(dir, 'checkout');
  writeFileSync(join(repo, 'README.md'), '# Checkout\nRepository evidence: keyboard-first basket checkout.\n');
  writeFileSync(join(repo, 'index.ts'), 'export const checkout = true;\n');
  await git(repo, ['add', 'README.md', 'index.ts']);
  await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'Add checkout']);
  const project = await rt.projects.register({ repoPath: repo, name: 'Checkout' }, 't');
  const agent = rt.agents.create({ name: 'Ada', role: 'Frontend developer', provider: 'codex' }, 't');
  const content = 'Saved overview body from an earlier run.';
  const saved = rt.knowledge.writeRevision({ projectId: project.id, canonicalKey: OVERVIEW_KEY, docType: 'architecture',
    title: 'Project overview', content, provenance: { source: 'hub_scan', model: options.model ?? 'scripted' }, actor: 'system' });
  // Confirming unchanged text still makes it a person's protected overview; provenance stays scripted.
  if (options.humanProtected) rt.knowledge.humanEdit(saved.document.id, { expectedVersion: 1, content }, 't');
  rt.hubSuggestions.refresh(project.id, agent.id, 'en');
  await rt.hubSuggestions.idle();
  return { rt, project, agent, content, backend, calls: scripted.calls };
}

describe('Hub overview after switching from demo to real execution', () => {
  it('uses repository evidence instead of an automatic scripted overview without deleting the saved document', async () => {
    const { rt, project, agent, content, calls } = await prepare({ backend: 'cli' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.prompt).not.toContain(content);
    expect(calls[0]!.prompt).toContain('Repository evidence: keyboard-first basket checkout.');
    expect(rt.knowledge.overview(project.id)?.content).toBe(content);
    expect(await rt.hubSuggestions.view(project.id, agent.id, 'en', { fill: false })).toMatchObject({ status: 'ready', error: null });
  });

  it('invalidates a fresh successful pool when its automatic demo overview stops being usable', async () => {
    const { rt, project, agent, content, backend, calls } = await prepare({ backend: 'scripted' });
    expect(calls[0]!.prompt).toContain(content);
    await rt.hubSuggestions.view(project.id, agent.id, 'en');
    await rt.hubSuggestions.idle();
    expect(calls).toHaveLength(1);
    // Hold the independent repository scan so this checks the card pool's own invalidation.
    new HubSuggestionStore(rt.db).scanFailed(project.id, '2099-01-01T00:00:00.000Z');
    rt.close();
    backend.name = 'cli';
    const reopened = runtime = makeRuntime(dir!, {}, { backend });
    await reopened.hubSuggestions.view(project.id, agent.id, 'en');
    await reopened.hubSuggestions.idle();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.prompt).not.toContain(content);
    expect(calls[1]!.prompt).toContain('Repository evidence: keyboard-first basket checkout.');
    expect(await reopened.hubSuggestions.view(project.id, agent.id, 'en', { fill: false })).toMatchObject({ status: 'ready', error: null });
  });

  it.each([
    { backend: 'cli' as const, humanProtected: true, label: 'a person confirmed its content' },
    { backend: 'cli' as const, model: 'gpt-5.6-luna', label: 'a real model made it' },
    { backend: 'scripted' as const, label: 'the runtime is still in demo mode' },
  ])('keeps the saved overview when $label', async (options) => {
    const { content, calls } = await prepare(options);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.prompt).toContain(content);
    expect(calls[0]!.prompt).not.toContain('Repository evidence: keyboard-first basket checkout.');
  });
});
