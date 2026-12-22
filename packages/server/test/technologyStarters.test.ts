import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { m, type Locale } from '@orqestria/i18n';
import { buildBuiltinCatalog, curatedJson } from '../src/catalog/curated.ts';
import { buildTechnologyStarters, technologyStarterMessages, TECHNOLOGY_STARTERS } from '../src/catalog/technologyStarters.ts';
import { buildProjectFoundations } from '../src/catalog/projectFoundations.ts';
import { digest, safeSource, validateBundle, type Bundle } from '../src/catalog/bundle.ts';
import { verifiedBuiltinEntities } from '../src/catalog/builtins.ts';
import { DEFAULT_TEAM, seedDefaultMember } from '../src/defaultTeam.ts';
import { ScriptedBackend } from '../src/execution/backend.ts';
import { git } from '../src/git.ts';
import { layout } from '../src/layout.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRuntime, scratchDir } from './helpers.ts';

const builtin = buildBuiltinCatalog();
const starters = buildTechnologyStarters(builtin);
const dirs: string[] = [], runtimes: Runtime[] = [];
afterEach(() => { for (const rt of runtimes.splice(0)) rt.close(); for (const dir of dirs.splice(0)) cleanup(dir); vi.restoreAllMocks(); });
const sourceFile = (bundle: Bundle, path: string) => {
  const file = bundle.entities.projects[0]!.files.find((entry) => entry.path === path)!;
  return Buffer.from(bundle.blobs[file.blob]!, 'base64').toString('utf8');
};
const forKind = (kind: string) => starters.find(({ bundle }) => bundle.package.id === `orqestria-project-starter-${kind}`)!;
type Message = (inputs: Record<string, string>, options: { locale: Locale }) => string;
const message = (key: string, locale: Locale) => (m as unknown as Record<string, Message>)[`catalog_starters_${key}`]!({}, { locale });

function fixture(shipped = false) {
  const dir = scratchDir(); dirs.push(dir);
  const backend = new ScriptedBackend();
  const rt = makeRuntime(dir, {}, { backend, ...(shipped ? { builtinSkillDir: layout.builtinSkillDir } : {}), skillHomeDir: join(dir, 'isolated-person') });
  runtimes.push(rt); return { dir, rt, backend };
}

describe('runnable technology starter packages', () => {
  it('exports two valid standalone source trees with pinned dependencies and no private/generated files', () => {
    expect(starters).toHaveLength(2);
    for (const kind of TECHNOLOGY_STARTERS) {
      const { bundle } = forKind(kind);
      expect(validateBundle(bundle)).toEqual(bundle);
      expect(bundle.package.kind).toBe('project');
      expect(bundle.package.root).toBe(`project-starter-${kind}`);
      expect(bundle.entities.projects).toHaveLength(1);
      const paths = bundle.entities.projects[0]!.files.map((file) => file.path);
      expect(paths.every(safeSource)).toBe(true);
      for (const path of paths) expect(path).not.toMatch(/(?:^|\/)(?:\.git|\.orqestria|node_modules|vendor|\.next|\.env|database\.sqlite)(?:\/|$)/);
      expect(paths.some((path) => /(?:^|\/)LICENSE$/.test(path))).toBe(true);
      expect(paths).toContain(kind === 'laravel' ? 'artisan' : 'package.json');
      expect(paths).toContain(kind === 'laravel' ? 'composer.lock' : 'package-lock.json');
      const dependencies = JSON.parse(sourceFile(bundle, kind === 'laravel' ? 'composer.json' : 'package.json'));
      if (kind === 'laravel') {
        expect(dependencies.require['laravel/framework']).toBe('^13.38');
        expect(JSON.parse(sourceFile(bundle, 'composer.lock')).packages.find((item: { name: string }) => item.name === 'laravel/framework').version).toBe('v13.38.0');
      } else {
        expect(dependencies.dependencies).toMatchObject({ next: '16.4.3', react: '19.3.1', 'react-dom': '19.3.1' });
        expect(JSON.parse(sourceFile(bundle, 'package-lock.json')).packages['node_modules/next'].version).toBe('16.4.3');
      }
      const verified = verifiedBuiltinEntities(bundle);
      for (const dependency of [...bundle.entities.agents, ...bundle.entities.skills]) expect(verified.has(dependency.id)).toBe(true);
    }
  });

  it('derives every application dictionary and three readable setup guides from the shared catalog', () => {
    for (const kind of TECHNOLOGY_STARTERS) {
      const { bundle, editorial } = forKind(kind);
      for (const locale of ['en', 'hu', 'de'] as const) {
        const messages = technologyStarterMessages(kind, locale);
        expect(Object.keys(messages)).toHaveLength(18);
        expect(messages.title).toBe(message('ui_title', locale));
        expect(messages.app_name).toBe(message(`${kind}_name`, locale));
        const dictionary = sourceFile(bundle, kind === 'laravel' ? `lang/${locale}/starter.php` : `messages/${locale}.json`);
        if (kind === 'nextjs') expect(JSON.parse(dictionary)).toEqual(messages);
        else for (const text of Object.values(messages)) expect(dictionary).toContain(text.replaceAll('\\', '\\\\').replaceAll("'", "\\'"));
        expect(sourceFile(bundle, locale === 'en' ? 'README.md' : `README.${locale}.md`)).toBe(editorial[locale].readme + '\n');
        expect(editorial[locale].readme).toContain(message('install', locale));
        expect(editorial[locale].readme).toContain(message('scope', locale));
        expect(editorial[locale].readme).toContain(`https://orqestria.com/${locale}/catalog/collections`);
        expect(editorial[locale].readme).toContain(kind === 'laravel' ? 'php vendor/bin/phpunit' : 'npm test');
      }
    }
  });

  it('keeps no free text from the browser in the Next.js reporter: a standard type, no message, only its own built frames', async () => {
    const { bundle } = forKind('nextjs');
    const dir = scratchDir(); dirs.push(dir);
    for (const path of ['package.json', 'lib/orqestria-errors.js', 'app/orqestria/errors/route.js']) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), sourceFile(bundle, path));
    }
    const lines: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((line: unknown) => { lines.push(String(line)); });
    const { POST } = await import(pathToFileURL(join(dir, 'app/orqestria/errors/route.js')).href) as { POST: (request: Request) => Promise<Response> };
    const origin = 'https://shop.example';
    const stack = [`TypeError: Kornelia Szabo has no address`, `    at onClick (${origin}/_next/static/chunks/app/page-1a2b.js?v=3:3:14)`,
      '    at https://cdn.example.com/customers/Kornelia.js:1:2', `    at ${origin}/customers/Kornelia:9:1`].join('\n');
    const post = (body: unknown, headers: Record<string, string>) => POST(new Request(`${origin}/orqestria/errors`, { method: 'POST', headers, body: JSON.stringify(body) }));
    expect((await post({ type: 'TypeError', message: 'Kornelia Szabo, 1 Main Street', stack, route: '/customers/kornelia-szabo?tab=orders' }, { origin })).status).toBe(204);
    // A type outside the standard error classes, and no Origin to show a frame is the app's own.
    expect((await post({ type: 'Kornelia Szabo', message: 'Kornelia', stack, route: '/' }, {})).status).toBe(204);
    const reports = lines.map((line) => JSON.parse(line.slice('orqestria-error '.length)) as Record<string, unknown>);
    expect(reports).toHaveLength(2);
    expect(reports[0]).toMatchObject({ v: 1, kind: 'browser', type: 'TypeError', message: '', route: '/customers',
      frames: [{ file: '/_next/static/chunks/app/page-1a2b.js', function: 'onClick', line: 3, column: 14, inApp: true }] });
    expect(reports[1]).toMatchObject({ kind: 'browser', type: 'Error', message: '', route: '/', frames: [] });
    expect(lines.join('\n').toLowerCase()).not.toContain('kornelia');
  });

  it('is deterministic and keeps the fifteen existing projects unchanged when shared guidance is updated', () => {
    expect(curatedJson(buildTechnologyStarters([...builtin].reverse()))).toBe(curatedJson(starters));
    expect(() => buildTechnologyStarters(builtin.filter(({ bundle }) => bundle.package.id !== 'orqestria-agent-orion'))).toThrow('Missing starter agent');
    // The approved anti-slop integration adds one project skill ID and changes its derived version;
    // the updated starter goldens retain exact source/readme/agent/workflow coverage for all 15 projects.
    for (const { bundle } of starters) {
      expect(bundle.entities.projects[0]!.skillIds.filter((id) => id === 'skill-anti-slop')).toEqual(['skill-anti-slop']);
      expect(bundle.entities.projects[0]!.skillIds.filter((id) => id === 'skill-scroll-craft')).toEqual(['skill-scroll-craft']);
    }
    const published = JSON.parse(readFileSync(new URL('./fixtures/catalog-project-content-0.5.978.json', import.meta.url), 'utf8')) as Array<{ id: string; projectSha256: string }>;
    const actual = [...buildProjectFoundations(builtin), ...starters].filter(({ bundle }) => published.some(({ id }) => id === bundle.package.id))
      .map(({ bundle }) => ({ id: bundle.package.id, projectSha256: digest(curatedJson(bundle.entities.projects[0])) }));
    expect(actual).toEqual(published);
  });

  it.each(TECHNOLOGY_STARTERS)('installs %s as a Git project without executing its setup; repeat installation is idempotent', async (kind) => {
    const { dir, rt, backend } = fixture(true);
    await rt.skills.discover('test');
    const orion = seedDefaultMember(rt, DEFAULT_TEAM.find(({ name }) => name === 'Orion')!, 'test');
    const edited = rt.agents.update(orion.id, { role: 'My project planner' }, 'test');
    const launch = vi.spyOn(rt.launch, 'start');
    const bundle = forKind(kind).bundle;
    const preview = await rt.catalog.preview({ bundle: JSON.parse(curatedJson(bundle)) });
    const request = { previewId: preview.previewId, confirm: true, project: { name: `starter-${kind}`, parentPath: dir } };
    const receipt = await rt.catalog.install(request, 'test');
    const project = rt.projects.get(receipt.root);
    expect(receipt.mappedIds.agents['agent-orion']).toBe(orion.id);
    expect(rt.agents.get(orion.id)).toEqual(edited);
    for (const file of bundle.entities.projects[0]!.files) expect(readFileSync(join(project.repoPath, file.path))).toEqual(Buffer.from(bundle.blobs[file.blob]!, 'base64'));
    expect((await git(project.repoPath, ['status', '--porcelain'])).stdout).toBe('');
    expect((await git(project.repoPath, ['rev-list', '--count', 'HEAD'])).stdout.trim()).toBe('1');
    for (const generated of ['.env', 'vendor', 'node_modules', '.next']) expect(existsSync(join(project.repoPath, generated))).toBe(false);
    expect(launch).not.toHaveBeenCalled(); expect(backend.calls).toEqual([]);
    expect(rt.workItems.list(project.id)).toEqual([]);
    expect((await rt.catalog.install(request, 'test')).id).toBe(receipt.id);
    expect(rt.projects.list()).toHaveLength(1);
    const status = rt.catalog.status([{ id: bundle.package.id, version: bundle.package.version }]).states[0]!;
    expect(status.state).toBe('installed'); expect(status.installed).toBe(status.total);
    writeFileSync(join(project.repoPath, 'README.md'), 'Local project edits stay local.\n');
    expect(rt.catalog.status([{ id: bundle.package.id, version: bundle.package.version }]).states[0]).toEqual(status);
    const secondPreview = await rt.catalog.preview({ templateId: rt.catalog.library().templates[0]!.id });
    const second = await rt.catalog.install({ previewId: secondPreview.previewId, confirm: true, project: { name: `another-${kind}`, parentPath: dir } }, 'test');
    expect(second.root).not.toBe(receipt.root); expect(rt.projects.list()).toHaveLength(2);
    expect(readFileSync(join(project.repoPath, 'README.md'), 'utf8')).toBe('Local project edits stay local.\n');
  }, 30_000);

  it.each(TECHNOLOGY_STARTERS)('recognizes only the exact public %s template and current dependencies', async (kind) => {
    const { dir, rt } = fixture();
    const bundle = forKind(kind).bundle, request = { id: bundle.package.id, version: bundle.package.version };
    const requests = starters.map(({ bundle: item }) => ({ id: item.package.id, version: item.package.version }));
    const before = rt.catalog.status([...requests, { ...request, version: '999.0.0' }, { id: 'private-customer-starter', version: request.version }]).states;
    expect(before.map(({ id, version }) => ({ id, version }))).toEqual(requests);
    expect(before.every((state) => state.state === 'available' && state.installed === 0)).toBe(true);
    const preview = await rt.catalog.preview({ bundle: JSON.parse(curatedJson(bundle)) });
    const receipt = await rt.catalog.install({ previewId: preview.previewId, confirm: true, project: { name: `private-${kind}`, parentPath: dir } }, 'test');
    const installed = rt.catalog.status([request]).states[0]!;
    expect(installed.state).toBe('installed'); expect(installed.attention).toBeGreaterThan(0);
    rmSync(rt.projects.get(receipt.root).repoPath, { recursive: true, force: true });
    expect(rt.catalog.status([request]).states[0]).toEqual(installed);
    const saved = rt.db.prepare('SELECT id,bundle FROM catalog_templates').get() as { id: string; bundle: string };
    const tampered = JSON.parse(saved.bundle) as Bundle;
    tampered.entities.projects[0]!.name = 'Unrelated project';
    const bytes = JSON.stringify(tampered);
    rt.db.prepare('UPDATE catalog_templates SET id=?,bundle=? WHERE id=?').run(digest(bytes), bytes, saved.id);
    expect(rt.catalog.status([request]).states[0]).toMatchObject({ state: 'partial', installed: installed.total - 1 });
  }, 30_000);
});
