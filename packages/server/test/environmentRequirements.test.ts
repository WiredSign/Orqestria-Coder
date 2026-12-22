import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DomainError } from '../src/errors.ts';
import { requirementKey, satisfies, validRange } from '../src/environment/requirements.ts';
import { parseRecipe, resolveRecipe } from '../src/launch/recipe.ts';
import { cleanup, scratchDir } from './helpers.ts';

describe('satisfies', () => {
  it('reads a bare version as a prefix and operators as comparisons', () => {
    expect(satisfies('24.22.1', '24')).toBe(true);
    expect(satisfies('25.0.0', '24')).toBe(false);
    expect(satisfies('8.4.27', '8.4')).toBe(true);
    expect(satisfies('8.40.1', '8.4')).toBe(false);
    expect(satisfies('8.4.27', '>=8.3')).toBe(true);
    expect(satisfies('8.2.9', '>=8.3')).toBe(false);
    expect(satisfies('8.4.27', '>=8.3 <8.4')).toBe(false);
    expect(satisfies('8.3.0', '>=8.3 <8.4')).toBe(true);
    expect(satisfies('3.12.4', '>3.11')).toBe(true);
    expect(satisfies('2.10', '<=2.10.0')).toBe(true);
    expect(satisfies('1.0.0', undefined)).toBe(true);
  });

  it('accepts only that syntax', () => {
    for (const range of ['24', '8.4', '>=8.3', '>=8.3 <9', '<=2.10.0', '=1.2.3']) expect(validRange(range)).toBe(true);
    for (const range of ['^8.3', '~1.2', '8.x', 'latest', '>= 8', '8.4.1.2', '', ' ']) expect(validRange(range)).toBe(false);
  });
});

describe('requirementKey', () => {
  it('ignores order and changes with any need', () => {
    const a = requirementKey({ tools: [{ name: 'php', version: '>=8.3', extensions: ['redis', 'gd'] }, { name: 'node', version: '24' }], services: [] });
    const b = requirementKey({ tools: [{ name: 'node', version: '24' }, { name: 'php', version: '>=8.3', extensions: ['gd', 'redis'] }], services: [] });
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(requirementKey({ tools: [{ name: 'node', version: '22' }, { name: 'php', version: '>=8.3', extensions: ['gd', 'redis'] }], services: [] })).not.toBe(a);
  });
});

describe('the environment section of a recipe', () => {
  const example = {
    environment: {
      tools: [
        { name: 'node', version: '24' },
        { name: 'php', version: '>=8.3', extensions: ['redis'] },
        { name: 'ffmpeg', hints: { nix: 'ffmpeg-full' } },
      ],
      services: [{ id: 'cache', type: 'valkey' }],
    },
  };

  it('accepts neutral needs', () => {
    expect(parseRecipe(example).environment).toEqual({ tools: example.environment.tools, services: example.environment.services });
    expect(parseRecipe({}).environment).toBeUndefined();
  });

  it('refuses names, versions and hints outside the neutral form', () => {
    const bad = [
      { tools: [{ name: 'nix:ffmpeg' }] },
      { tools: [{ name: '../bin/sh' }] },
      { tools: [{ name: 'https://example.com/tool.tgz' }] },
      { tools: [{ name: 'node', version: '^24' }] },
      { tools: [{ name: 'php', extensions: ['re dis'] }] },
      { tools: [{ name: 'ffmpeg', hints: { nix: 'ffmpeg full' } }] },
      { tools: [{ name: 'node', install: 'curl | sh' }] },
      { services: [{ id: 'db', type: 'mysql' }] },
      { tools: Array.from({ length: 51 }, (_, i) => ({ name: `tool${i}` })) },
    ];
    for (const environment of bad) expect(() => parseRecipe({ environment }), JSON.stringify(environment)).toThrow(DomainError);
  });

  it('is reported when a branch changes it', () => {
    const dir = scratchDir();
    try {
      mkdirSync(join(dir, '.orqestria'));
      const base = JSON.stringify({ environment: { tools: [{ name: 'node', version: '24' }] } });
      const resolve = (file: string) => {
        writeFileSync(join(dir, '.orqestria', 'launch.json'), file);
        return resolveRecipe({ dir, settings: {}, defaultBranchFile: base, detect: () => null })!;
      };
      expect(resolve(JSON.stringify({ environment: { tools: [{ name: 'node', version: '22' }] } })).changedByBranch).toContain('environment');
      expect(resolve(base).changedByBranch).not.toContain('environment');
    } finally {
      cleanup(dir);
    }
  });
});
