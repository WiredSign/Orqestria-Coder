import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { m, type Locale } from '@orqestria/i18n';
import { buildBuiltinCatalog, curatedJson } from '../src/catalog/curated.ts';
import { buildProjectFoundations } from '../src/catalog/projectFoundations.ts';
import { FOUNDATION_REPOSITORIES, PROJECT_FOUNDATIONS } from '../src/catalog/projectFoundationDefinitions.ts';
import { digest, safeSource, validateBundle, type Bundle } from '../src/catalog/bundle.ts';
import { verifiedBuiltinEntities } from '../src/catalog/builtins.ts';
import { DEFAULT_TEAM, seedDefaultMember } from '../src/defaultTeam.ts';
import { layout } from '../src/layout.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRuntime, scratchDir } from './helpers.ts';

const builtin = buildBuiltinCatalog();
const packages = buildProjectFoundations(builtin).filter(({ bundle }) => !bundle.package.id.startsWith('orqestria-project-foundation-game-'));
const dirs: string[] = [], runtimes: Runtime[] = [];
afterEach(() => { for (const rt of runtimes.splice(0)) rt.close(); for (const dir of dirs.splice(0)) cleanup(dir); });
const document = (bundle: Bundle, path: string): string => {
  const file = bundle.entities.projects[0]!.files.find((entry) => entry.path === path)!;
  return Buffer.from(bundle.blobs[file.blob]!, 'base64').toString('utf8');
};
type Message = (inputs: Record<string, string>, options: { locale: Locale }) => string;
const message = (key: string, locale: Locale): string => (m as unknown as Record<string, Message>)[key]!({}, { locale });

describe('project foundation planning packages', () => {
  it('covers all sixteen categories with stable identities and the verified repository shortlist', () => {
    expect(PROJECT_FOUNDATIONS).toHaveLength(16);
    expect(packages).toHaveLength(16);
    expect(new Set(packages.map(({ bundle }) => bundle.package.id)).size).toBe(16);
    expect(builtin.every(({ bundle }) => bundle.package.kind !== 'project')).toBe(true);
    for (const foundation of PROJECT_FOUNDATIONS) {
      const { bundle } = packages.find(({ bundle }) => bundle.package.id === `orqestria-project-foundation-${foundation.id}`)!;
      expect(validateBundle(bundle)).toEqual(bundle);
      expect(bundle.package.kind).toBe('project');
      expect(bundle.package.root).toBe(`project-foundation-${foundation.id}`);
      expect(bundle.entities.projects).toHaveLength(1);
      expect(bundle.entities.teams).toEqual([]);
      expect(bundle.entities.workflows).toEqual([]);
      expect(foundation.repositoryIds.length).toBeGreaterThanOrEqual(2);
      for (const id of foundation.repositoryIds) {
        const source = FOUNDATION_REPOSITORIES[id];
        expect(source.url).toMatch(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/);
        expect(bundle.package.readme).toContain(source.url);
      }
    }
    expect(FOUNDATION_REPOSITORIES['snipe-it'].url).toBe('https://github.com/grokability/snipe-it');
    expect(PROJECT_FOUNDATIONS.find(({ id }) => id === 'recruitment')!.repositoryIds).toEqual(['frappe-hr', 'horilla', 'orangehrm']);
  });

  it('contains category-specific briefs, proposed tasks and acceptance criteria in every language', () => {
    for (const [index, { bundle, editorial }] of packages.entries()) {
      const foundation = PROJECT_FOUNDATIONS[index]!;
      const starter = 'focus' in foundation;
      expect(bundle.entities.projects[0]!.files).toHaveLength(starter ? 15 : 12);
      for (const locale of ['en', 'hu', 'de'] as const) {
        const scenario = message(`catalog_foundations_${foundation.id.replaceAll('-', '_')}_scenario`, locale);
        const records = message(`catalog_foundations_${foundation.id.replaceAll('-', '_')}_records`, locale);
        const readme = document(bundle, locale === 'en' ? 'README.md' : `README.${locale}.md`);
        expect(readme).toBe(editorial[locale].readme + '\n');
        expect(readme).toContain(message('catalog_foundations_scope', locale));
        expect(readme).toContain(`## ${message('catalog_foundations_documents_section_title', locale)}`);
        expect(readme).not.toMatch(/\]\(planning\//);
        expect(readme).toContain(scenario);
        expect(readme).toContain(records);
        expect(readme).toContain(`https://orqestria.com/${locale}/catalog/collections/${foundation.id}`);
        expect(editorial[locale].readme.length).toBeLessThan(20_000);
        const brief = document(bundle, `planning/${locale}/brief.md`);
        expect(brief).toContain(scenario);
        expect(brief).toContain(records);
        const tasks = document(bundle, `planning/${locale}/proposed-tasks.md`);
        expect(tasks).toContain(message('catalog_foundations_task_proposals', locale));
        expect(tasks).toContain(message('catalog_foundations_task_compare', locale));
        expect(tasks).toContain(message('catalog_foundations_task_verify', locale));
        expect(tasks).toContain(scenario);
        expect(tasks).toContain(records);
        const acceptance = document(bundle, `planning/${locale}/acceptance.md`);
        expect(acceptance.match(/^- \[ \]/gm)).toHaveLength(starter ? 7 : 6);
        if (starter) {
          const selection = document(bundle, `planning/${locale}/starter-selection.md`);
          expect(selection).toContain(message(`catalog_foundations_${foundation.id.replaceAll('-', '_')}_selection`, locale));
          expect(acceptance).toContain(message(`catalog_foundations_${foundation.id.replaceAll('-', '_')}_delivery`, locale));
        }
        for (const key of ['permissions', 'restore', 'upgrade']) expect(acceptance).toContain(message(`catalog_foundations_acceptance_${key}`, locale));
        expect(editorial[locale].requirements).toHaveLength(3);
      }
      expect(editorial.hu.readme).not.toBe(editorial.en.readme);
      expect(editorial.de.readme).not.toBe(editorial.en.readme);
    }
  });

  it('ships only nonexecutable project Markdown and references every blob without temporary input paths', () => {
    for (const { bundle } of packages) {
      for (const file of bundle.entities.projects[0]!.files) {
        expect(file.path).toMatch(/\.md$/);
        expect(file.executable).toBe(false);
        expect(safeSource(file.path)).toBe(true);
        const bytes = Buffer.from(bundle.blobs[file.blob]!, 'base64');
        expect(digest(bytes)).toBe(file.blob);
        expect(bytes.toString()).not.toMatch(/\/private\/tmp|\/Users\/|curl\s|wget\s|npm install|git clone|```(?:sh|bash|shell)/);
      }
      const project = bundle.entities.projects[0]!;
      expect(project.workflowIds).toEqual([]);
      expect(project.readme).toBe(bundle.package.readme);
    }
  });

  it('reuses byte-identical agents, skills and portraits without relabelling project entities as builtins', () => {
    const originals = new Map(builtin.flatMap(({ bundle }) => Object.values(bundle.entities).flat()).map((entry) => [entry.id, curatedJson(entry)]));
    for (const [index, { bundle }] of packages.entries()) {
      const foundation = PROJECT_FOUNDATIONS[index]!;
      expect(bundle.entities.agents.map((a) => a.profile.name).sort()).toEqual([...foundation.agents].sort());
      expect(verifiedBuiltinEntities(bundle).size).toBe(bundle.entities.agents.length + bundle.entities.skills.length);
      for (const entity of [...bundle.entities.agents, ...bundle.entities.skills]) expect(curatedJson(entity)).toBe(originals.get(entity.id));
      expect(bundle.entities.projects[0]!.origin).toBe(bundle.package.id);
      expect(bundle.entities.projects[0]!.origin).not.toContain('builtin');
      expect(bundle.entities.projects[0]!.skillIds).toContain('skill-business-project-foundations');
    }
  }, 30_000);

  it('is deterministic across source order and rejects incomplete dependency input', () => {
    const reversed = buildProjectFoundations([...builtin].reverse()).filter(({ bundle }) => !bundle.package.id.startsWith('orqestria-project-foundation-game-'));
    expect(digest(curatedJson(reversed))).toBe(digest(curatedJson(packages)));
    for (const { bundle } of packages) {
      expect(bundle.package.version).toMatch(/^1\.0\.0\+[a-f0-9]{24}$/);
      expect(bundle.entities.projects[0]!.version).toMatch(/^1\.0\.0\+[a-f0-9]{24}$/);
    }
    expect(() => buildProjectFoundations(builtin.filter(({ bundle }) => bundle.package.id !== 'orqestria-agent-orion'))).toThrow('Missing foundation agent');
    const incomplete = structuredClone(builtin);
    incomplete.find(({ bundle }) => bundle.package.id === 'orqestria-agent-orion')!.bundle.entities.skills = [];
    expect(() => buildProjectFoundations(incomplete)).toThrow('Missing foundation skill');
  });

  it('installs a real project with reusable local agents, documents and no precreated board work', async () => {
    const dir = scratchDir(); dirs.push(dir);
    const rt = makeRuntime(dir, {}, { builtinSkillDir: layout.builtinSkillDir, skillHomeDir: join(dir, 'isolated-person') }); runtimes.push(rt);
    await rt.skills.discover('test');
    const original = seedDefaultMember(rt, DEFAULT_TEAM.find(({ name }) => name === 'Orion')!, 'test');
    const edited = rt.agents.update(original.id, { role: 'My existing planner role' }, 'test');
    const bundle = packages.find(({ bundle }) => bundle.package.id === 'orqestria-project-foundation-crm')!.bundle;
    const preview = await rt.catalog.preview({ bundle });
    const request = { previewId: preview.previewId, confirm: true, project: { name: 'CRM planning', parentPath: dir } };
    const receipt = await rt.catalog.install(request, 'test');
    const project = rt.projects.get(receipt.root);
    expect(receipt.mappedIds.agents['agent-orion']).toBe(original.id);
    expect(rt.agents.get(original.id)).toEqual(edited);
    expect(project.settings.catalogAgentIds).toEqual(bundle.entities.projects[0]!.agentIds.map((id) => receipt.mappedIds.agents[id]));
    for (const file of bundle.entities.projects[0]!.files) expect(readFileSync(join(project.repoPath, file.path))).toEqual(Buffer.from(bundle.blobs[file.blob]!, 'base64'));
    expect(rt.workItems.list(project.id)).toEqual([]);
    expect(rt.catalog.status([{ id: bundle.package.id, version: bundle.package.version }]).states[0]!.state).toBe('installed');
    expect((await rt.catalog.install(request, 'test')).id).toBe(receipt.id);
    expect(rt.projects.list()).toHaveLength(1);
  }, 30_000);
});
