import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { Runtime } from '../src/runtime.ts';
import { skillFileUrl, skillNameFromPath } from '../src/skills.ts';
import { makeRuntime, scratchDir, cleanup } from './helpers.ts';

let dir: string | undefined;
let server: Server | undefined;
const runtimes: Runtime[] = [];
afterEach(async () => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
  await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
  server = undefined;
});

const PAGES: Record<string, { status?: number; type?: string; body: string }> = {
  '/skills/api-design/SKILL.md': { type: 'text/plain; charset=utf-8', body: '---\ndescription: REST endpoint naming\n---\n# API design\n\nUse nouns.' },
  '/named.md': { type: 'text/markdown', body: '---\nname: release-notes\n---\nSummarize changes.' },
  '/page': { type: 'text/html', body: '<!doctype html><html><body>GitHub</body></html>' },
  '/empty.md': { type: 'text/plain', body: '  \n' },
  '/big.md': { type: 'text/plain', body: `---\nname: big\n---\n${'x'.repeat(300 * 1024)}` },
};

async function setup(): Promise<{ rt: Runtime; base: string }> {
  dir = scratchDir();
  const rt = makeRuntime(dir, {}, { skillHomeDir: `${dir}/skill-home` });
  runtimes.push(rt);
  server = createServer((req, res) => {
    const page = PAGES[req.url ?? ''];
    if (!page) {
      res.writeHead(404).end('Not found');
      return;
    }
    res.writeHead(page.status ?? 200, { 'content-type': page.type ?? 'text/plain' }).end(page.body);
  });
  await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done));
  return { rt, base: `http://127.0.0.1:${(server!.address() as AddressInfo).port}` };
}

describe('Importing a SKILL.md from a link', () => {
  it('opens GitHub file, skill folder and repository pages and gists as their raw file', () => {
    expect(skillFileUrl('https://github.com/acme/skills/blob/main/skills/pdf/SKILL.md').href)
      .toBe('https://raw.githubusercontent.com/acme/skills/main/skills/pdf/SKILL.md');
    expect(skillFileUrl(' https://github.com/acme/skills/tree/main/skills/pdf/ ').href)
      .toBe('https://raw.githubusercontent.com/acme/skills/main/skills/pdf/SKILL.md');
    expect(skillFileUrl('https://github.com/acme/my-skill').href).toBe('https://raw.githubusercontent.com/acme/my-skill/HEAD/SKILL.md');
    expect(skillFileUrl('https://gist.github.com/ann/0123abc').href).toBe('https://gist.githubusercontent.com/ann/0123abc/raw');
    expect(skillFileUrl('https://example.com/a/SKILL.md?x=1').href).toBe('https://example.com/a/SKILL.md?x=1');
    expect(() => skillFileUrl('example.com/SKILL.md')).toThrow(/whole link/);
    expect(() => skillFileUrl('file:///etc/passwd')).toThrow(/http and https/);
  });

  it('names a skill without a front matter name after its folder or file', () => {
    expect(skillNameFromPath('/acme/skills/main/skills/api-design/SKILL.md')).toBe('api-design');
    expect(skillNameFromPath('/notes/release-notes.md')).toBe('release-notes');
    expect(skillNameFromPath('/ann/0123abc/raw')).toBeUndefined();
  });

  it('imports the fetched file untrusted, named by its folder when the front matter has no name', async () => {
    const { rt, base } = await setup();
    const skill = await rt.skills.importFromUrl({ url: `${base}/skills/api-design/SKILL.md` }, 'u');
    expect(skill).toMatchObject({ name: 'api-design', description: 'REST endpoint naming', origin: 'import', trust: 'untrusted', usable: false });
    expect(skill.body).toContain('Use nouns.');
    expect((await rt.skills.importFromUrl({ url: `${base}/named.md` }, 'u')).name).toBe('release-notes');
  });

  it('says why a link cannot be imported', async () => {
    const { rt, base } = await setup();
    await expect(rt.skills.importFromUrl({ url: `${base}/page` }, 'u')).rejects.toThrow(/web page, not a SKILL\.md/);
    await expect(rt.skills.importFromUrl({ url: `${base}/missing/SKILL.md` }, 'u')).rejects.toThrow(/no SKILL\.md at/);
    await expect(rt.skills.importFromUrl({ url: `${base}/empty.md` }, 'u')).rejects.toThrow(/empty/);
    await expect(rt.skills.importFromUrl({ url: `${base}/big.md` }, 'u')).rejects.toMatchObject({ code: 'payload_too_large' });
    expect(rt.skills.list()).toHaveLength(0);
  });
});
