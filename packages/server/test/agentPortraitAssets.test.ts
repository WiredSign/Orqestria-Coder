import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { assertAgentPortraitAssets } from '../../../scripts/agentPortraitAssets.ts';
import { DEFAULT_TEAM } from '../src/defaultTeam.ts';

const REPO = resolve(__dirname, '../../..');
const PORTRAITS = [
  ['Niko', '/agents/portraits/119.png'],
  ['Riff', '/agents/portraits/117.png'],
  ['Tessa', '/agents/portraits/114-w.png'],
  ['Vega', '/agents/portraits/128-w.png'],
] as const;
const scratch: string[] = [];

function fixture() {
  const uiDir = mkdtempSync(join(tmpdir(), 'orqestria-portraits-'));
  scratch.push(uiDir);
  for (const member of DEFAULT_TEAM) {
    if (!member.avatarUrl?.startsWith('/agents/')) continue;
    const path = member.avatarUrl.slice(1);
    mkdirSync(dirname(join(uiDir, path)), { recursive: true });
    cpSync(join(REPO, 'packages/ui/assets', path), join(uiDir, path));
  }
  return { repo: REPO, uiDir, members: DEFAULT_TEAM };
}

afterEach(() => { for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true }); });

describe('shipped default-agent portraits', () => {
  it('keeps the four game specialists on the chosen new portraits and accepts a complete UI copy', () => {
    for (const [name, avatarUrl] of PORTRAITS) {
      expect(DEFAULT_TEAM.find((member) => member.name === name)?.avatarUrl).toBe(avatarUrl);
    }
    expect(() => assertAgentPortraitAssets(fixture())).not.toThrow();
  });

  it.each(PORTRAITS)('rejects a UI copy missing %s\'s portrait', (name, avatarUrl) => {
    const options = fixture();
    rmSync(join(options.uiDir, avatarUrl.slice(1)));
    expect(() => assertAgentPortraitAssets(options)).toThrow(name);
  });

  it('rejects stale or substituted portrait bytes in the built UI', () => {
    const options = fixture();
    writeFileSync(join(options.uiDir, 'agents/portraits/119.png'), 'stale image');
    expect(() => assertAgentPortraitAssets(options)).toThrow('Niko');
  });

  it('rejects a source checkout that is missing a seeded portrait', () => {
    const options = fixture();
    expect(() => assertAgentPortraitAssets({ ...options, repo: options.uiDir })).toThrow('source');
  });

  it('leaves intentional initials and external custom portraits out of the built-in asset check', () => {
    expect(() => assertAgentPortraitAssets({
      repo: REPO, uiDir: '/not-used', members: [
        { name: 'Initials', avatarUrl: null },
        { name: 'Custom', avatarUrl: 'https://example.com/portrait.png' },
        { name: 'Upload', avatarUrl: '/agent-avatars/upload.png' },
      ],
    })).not.toThrow();
  });
});
