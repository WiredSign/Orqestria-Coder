import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { portraitDataUrl, readPortrait } from '../src/agentPortrait.ts';
import { cleanup, scratchDir } from './helpers.ts';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) cleanup(d); });

function setup() {
  const dir = scratchDir();
  dirs.push(dir);
  const uiDir = join(dir, 'ui');
  const root = join(dir, 'repo');
  mkdirSync(join(uiDir, 'agents', 'portraits'), { recursive: true });
  mkdirSync(join(uiDir, 'agents', 'characters'), { recursive: true });
  mkdirSync(join(root, 'packages/ui/assets/agents'), { recursive: true });
  writeFileSync(join(uiDir, 'agents', 'portraits', '03.jpg'), 'jpg-bytes');
  writeFileSync(join(uiDir, 'agents', 'characters', 'quinn-w.webp'), 'character-bytes');
  writeFileSync(join(root, 'packages/ui/assets/agents', 'cortex.webp'), 'webp-bytes');
  const asked: string[] = [];
  const avatars = { read: async (name: string) => { asked.push(name); return { bytes: Buffer.from('png-bytes'), mime: 'image/png' }; } };
  return { deps: { avatars, uiDir, root }, asked };
}

describe('an agent portrait', () => {
  it('an uploaded avatar comes from the avatar store', async () => {
    const { deps, asked } = setup();
    const name = `${'a'.repeat(32)}.png`;
    expect(await readPortrait(`/avatars/${name}`, deps)).toEqual({ bytes: Buffer.from('png-bytes'), mime: 'image/png' });
    expect(asked).toEqual([name]);
  });

  it('a built-in portrait comes from the UI folder', async () => {
    const { deps } = setup();
    expect(await readPortrait('/agents/portraits/03.jpg', deps)).toEqual({ bytes: Buffer.from('jpg-bytes'), mime: 'image/jpeg' });
  });

  it('a character portrait comes from the characters folder', async () => {
    const { deps } = setup();
    expect(await readPortrait('/agents/characters/quinn-w.webp', deps)).toEqual({ bytes: Buffer.from('character-bytes'), mime: 'image/webp' });
  });

  it('falls back to the source folder when the UI is not built', async () => {
    const { deps } = setup();
    expect(await readPortrait('/agents/cortex.webp', deps)).toEqual({ bytes: Buffer.from('webp-bytes'), mime: 'image/webp' });
  });

  it('a path that escapes is refused', async () => {
    const { deps } = setup();
    expect(await readPortrait('/agents/../secrets/x', deps)).toBeNull();
    expect(await readPortrait('/elsewhere/x.png', deps)).toBeNull();
  });

  it('a missing file or no avatar is null', async () => {
    const { deps } = setup();
    expect(await readPortrait('/agents/portraits/99.jpg', deps)).toBeNull();
    expect(await readPortrait(null, deps)).toBeNull();
  });

  it('becomes a data URL', async () => {
    const { deps } = setup();
    expect(await portraitDataUrl('/agents/portraits/03.jpg', deps)).toBe(`data:image/jpeg;base64,${Buffer.from('jpg-bytes').toString('base64')}`);
    expect(await portraitDataUrl(null, deps)).toBeNull();
  });
});
