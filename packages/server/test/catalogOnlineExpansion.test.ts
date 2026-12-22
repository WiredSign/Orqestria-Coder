import { afterEach, expect, it, vi } from 'vitest';
import { appendFileSync } from 'node:fs';
import { digest } from '../src/catalog/bundle.ts';
import { makeRuntime, scratchDir } from './helpers.ts';

afterEach(() => vi.unstubAllGlobals());

it('installs a newly published reserved-origin skill without granting shipped identity or trusting its code', async () => {
  const runtime = makeRuntime(scratchDir());
  try {
    const skill = runtime.skills.importSkill({ content: '---\nname: new-online-skill\ndescription: Fresh published capability\n---\nEvaluate an incoming business goal.', name: 'New online skill' }, 'test');
    const bundle = await runtime.catalog.export({ kind: 'skill', id: skill.id, package: {
      id: 'orqestria-skill-new-online-skill', version: '1.0.0', name: 'New online skill', description: 'Fresh capability', readme: '', requirements: [],
    } });
    bundle.entities.skills[0]!.origin = 'orqestria-builtin-skill-new-online-skill';
    await expect(runtime.catalog.preview({ bundle })).rejects.toThrow();
    const bytes = JSON.stringify(bundle);
    vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(url.endsWith('/download') ? bytes : JSON.stringify({ sha256: digest(bytes) }))));
    const preview = await runtime.catalog.preview({ slug: bundle.package.id, version: bundle.package.version });
    const installed = await runtime.catalog.install({ previewId: preview.previewId, confirm: true }, 'test');
    expect(runtime.skills.get(installed.root).trust).toBe('untrusted');
    expect(runtime.db.prepare('SELECT 1 FROM catalog_builtin_identity WHERE local_id=?').get(installed.root)).toBeUndefined();
    const states = runtime.catalog.status([{ id: bundle.package.id, version: bundle.package.version }]).states;
    expect(states[0]).toMatchObject({ state: 'installed', installed: 1, total: 1, attention: 1 });
    expect(runtime.catalog.status([{ id: bundle.package.id, version: '1.0.0' }, { id: bundle.package.id, version: '2.0.0' }]).states)
      .toEqual(states);
    const again = await runtime.catalog.preview({ slug: bundle.package.id, version: bundle.package.version });
    expect(again.installed).toBe(true);
    expect((await runtime.catalog.install({ previewId: again.previewId, confirm: true }, 'test')).id).toBe(installed.id);
    const trusted = runtime.skills.setTrust(installed.root, 'trusted', 'test');
    appendFileSync(trusted.originPath!, '\nA newly edited local instruction.');
    const before = runtime.db.prepare('SELECT total_changes() AS n').get();
    expect(runtime.catalog.status([{ id: bundle.package.id, version: bundle.package.version }]).states[0]).toMatchObject({ state: 'installed', attention: 1 });
    expect(runtime.db.prepare('SELECT total_changes() AS n').get()).toEqual(before);
    runtime.db.prepare("UPDATE skills SET status='missing' WHERE id=?").run(installed.root);
    expect(runtime.catalog.status([{ id: bundle.package.id, version: bundle.package.version }]).states[0]?.state).toBe('available');
  } finally { runtime.close(); }
});

it('never promotes a checksum-mismatched download into a valid catalog identity', async () => {
  const runtime = makeRuntime(scratchDir());
  try {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(url.endsWith('/download') ? '{}' : JSON.stringify({ sha256: '0'.repeat(64) }))));
    await expect(runtime.catalog.preview({ slug: 'new-online-skill', version: '1.0.0' })).rejects.toThrow();
    expect(runtime.catalog.library().installations).toHaveLength(0);
  } finally { runtime.close(); }
});
