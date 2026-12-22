import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FEMALE_NAMES, GALLERY, MALE_NAMES, proposalPortrait, suggestAgent } from '../app/agentSuggest';

const ASSETS_DIR = join(__dirname, '..', 'assets');

/** A random source that walks through fixed values, so a test chooses what the suggestion picks. */
const sequence = (...values: number[]) => {
  let i = 0;
  return () => values[i++ % values.length]!;
};

const free = { names: [], avatarUrls: [] };

describe('portrait gallery', () => {
  it('offers the dedicated domain portraits with their names without assigning them to unrelated suggestions', () => {
    expect(GALLERY).toContainEqual({ url: '/agents/portraits/liora.png', gender: 'w', name: 'Liora' });
    expect(GALLERY).toContainEqual({ url: '/agents/portraits/silas.png', gender: 'm', name: 'Silas' });
    const reserved = ['/agents/portraits/liora.png', '/agents/portraits/silas.png'];
    const avatarUrls = GALLERY.map((portrait) => portrait.url).filter((url) => !reserved.includes(url));
    expect(suggestAgent({ names: [], avatarUrls })).toBeNull();
  });
  it('lists the named agents, the portraits and the characters, each once and with a gender', () => {
    const urls = GALLERY.map((p) => p.url);
    expect(new Set(urls).size).toBe(urls.length);
    expect(urls).toContain('/agents/cleo.webp');
    expect(urls).toContain('/agents/portraits/2-w.jpg');
    expect(urls).toContain('/agents/portraits/23.jpg');
    expect(urls).toContain('/agents/portraits/52-w.jpg');
    expect(urls).toContain('/agents/portraits/53.jpg');
    expect(urls).toContain('/agents/portraits/82-w.jpg');
    expect(urls).toContain('/agents/portraits/83.jpg');
    expect(urls).toContain('/agents/portraits/112-w.jpg');
    expect(urls).toContain('/agents/characters/dax.webp');
    expect(GALLERY.find((p) => p.url === '/agents/cleo.webp')?.gender).toBe('w');
    expect(GALLERY.find((p) => p.url === '/agents/leo.webp')?.gender).toBe('m');
    expect(GALLERY.find((p) => p.url === '/agents/portraits/2-w.jpg')?.gender).toBe('w');
    expect(GALLERY.find((p) => p.url === '/agents/portraits/23.jpg')?.gender).toBe('m');
    expect(GALLERY.find((p) => p.url === '/agents/portraits/52-w.jpg')?.gender).toBe('w');
    expect(GALLERY.find((p) => p.url === '/agents/portraits/53.jpg')?.gender).toBe('m');
    expect(GALLERY.find((p) => p.url === '/agents/portraits/82-w.jpg')?.gender).toBe('w');
    expect(GALLERY.find((p) => p.url === '/agents/portraits/83.jpg')?.gender).toBe('m');
    expect(GALLERY.find((p) => p.url === '/agents/portraits/112-w.jpg')?.gender).toBe('w');
    expect(GALLERY.find((p) => p.url === '/agents/characters/dax.webp')?.gender).toBe('m');
    for (const url of urls) expect(existsSync(join(ASSETS_DIR, url)), url).toBe(true);
  });
});

describe('suggestAgent', () => {
  it('suggests a portrait nobody wears and a name nobody has', () => {
    const taken = { names: ['Leo', 'Maya'], avatarUrls: GALLERY.slice(0, -1).map((p) => p.url) };
    const last = GALLERY.at(-1)!;
    const suggestion = suggestAgent(taken, sequence(0.5))!;
    expect(suggestion.avatarUrl).toBe(last.url);
    expect(['leo', 'maya']).not.toContain(suggestion.name.toLowerCase());
  });

  it("gives a woman's portrait a woman's name and a man's portrait a man's name", () => {
    const only = (url: string) => ({ names: [], avatarUrls: GALLERY.map((p) => p.url).filter((u) => u !== url) });
    expect(FEMALE_NAMES).toContain(suggestAgent(only('/agents/portraits/2-w.jpg'), sequence(0.3))!.name);
    expect(MALE_NAMES).toContain(suggestAgent(only('/agents/portraits/1.jpg'), sequence(0.3))!.name);
  });

  it('keeps the name a character portrait comes with while nobody has it', () => {
    const allBut = (url: string) => GALLERY.map((p) => p.url).filter((u) => u !== url);
    expect(suggestAgent({ names: [], avatarUrls: allBut('/agents/characters/lina-w.webp') }, sequence(0))!.name).toBe('Lina');
    const taken = suggestAgent({ names: ['lina'], avatarUrls: allBut('/agents/characters/lina-w.webp') }, sequence(0))!;
    expect(taken.name).not.toBe('Lina');
    expect(FEMALE_NAMES).toContain(taken.name);
  });

  it('does not suggest the portraits of the named agents', () => {
    for (let r = 0; r < 1; r += 0.01) {
      expect(suggestAgent(free, sequence(r))!.avatarUrl).toMatch(/^\/agents\/(portraits|characters)\//);
    }
  });

  it('has nothing to suggest when every portrait is worn', () => {
    expect(suggestAgent({ names: [], avatarUrls: GALLERY.map((p) => p.url) })).toBeNull();
  });
});

describe('proposalPortrait', () => {
  it("gives a proposed agent the character portrait of its name while nobody wears it", () => {
    expect(proposalPortrait({ name: 'Dax', gender: 'm', takenUrls: [] }, 'msg-1')).toBe('/agents/characters/dax.webp');
    expect(proposalPortrait({ name: 'lina', gender: null, takenUrls: [] }, 'msg-1')).toBe('/agents/characters/lina-w.webp');
  });

  it('otherwise picks a free portrait of the gender, the same one for the same message', () => {
    const taken = ['/agents/characters/dax.webp', '/agents/characters/dax-2.webp'];
    const first = proposalPortrait({ name: 'Dax', gender: 'm', takenUrls: taken }, 'msg-1')!;
    expect(taken).not.toContain(first);
    expect(GALLERY.find((p) => p.url === first)?.gender).toBe('m');
    expect(first).toMatch(/^\/agents\/(portraits|characters)\//);
    expect(proposalPortrait({ name: 'Dax', gender: 'm', takenUrls: taken }, 'msg-1')).toBe(first);
    expect(GALLERY.find((p) => p.url === proposalPortrait({ name: 'Zia', gender: 'w', takenUrls: [] }, 'msg-2'))?.gender).toBe('w');
  });

  it('has none when every portrait is worn', () => {
    expect(proposalPortrait({ name: 'Zia', gender: null, takenUrls: GALLERY.map((p) => p.url) }, 'msg-1')).toBeNull();
  });
});
