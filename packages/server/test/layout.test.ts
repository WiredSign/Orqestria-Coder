/**
 * Where the runtime finds its own files, from a source checkout and from the bundle a release ships
 * (Mac app design, "Code protection"). The bundle may sit under a path with spaces, as inside the app.
 */
import { existsSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { bundleLayout, layout, runtimeCodePaths, sourceLayout } from '../src/layout.ts';

describe('the runtime layout', () => {
  it('finds every file of a source checkout', () => {
    const src = resolve(import.meta.dirname, '../src');
    const l = sourceLayout(src);
    expect(l.bundled).toBe(false);
    expect(l.root).toBe(resolve(src, '../../..'));
    expect(existsSync(resolve(l.root, 'package.json'))).toBe(true);
    expect(l.builtinSkillDir.endsWith(sep)).toBe(true);
    expect(existsSync(l.builtinSkillDir)).toBe(true);
    expect(existsSync(l.notifierScript)).toBe(true);
    expect(existsSync(l.brandIcon)).toBe(true);
    expect(existsSync(l.agyBridge)).toBe(true);
    expect(existsSync(l.sshAgyBridge)).toBe(true);
    expect(l.uiDir).toBe(resolve(src, '../../ui/dist'));
    expect(l.phoneUiDir).toBe(resolve(src, '../../remote-ui/dist-phone'));
  });

  it('is the source layout in a checkout', () => {
    expect(layout).toEqual(sourceLayout(resolve(import.meta.dirname, '../src')));
  });

  it('protects earlier Node module lookup folders even before they exist', () => {
    expect(runtimeCodePaths()).toEqual(expect.arrayContaining([
      resolve(layout.root, 'packages/server/node_modules'),
      resolve(layout.root, 'packages/node_modules'),
      resolve(layout.root, 'node_modules'),
    ]));
  });

  it('lays a bundle out beside itself, spaces and all', () => {
    const dir = '/Applications/Orqestria Beta.app/Contents/Resources/runtime';
    const l = bundleLayout(dir);
    expect(l).toEqual({
      bundled: true,
      root: '/Applications/Orqestria Beta.app/Contents/Resources',
      uiDir: `${dir}/ui`,
      phoneUiDir: `${dir}/phone`,
      builtinSkillDir: `${dir}/skills/`,
      notifierScript: `${dir}/notifier/notifier.js`,
      brandIcon: `${dir}/brand/icon-512.png`,
      agyBridge: `${dir}/agy-bridge.mjs`,
      sshAgyBridge: `${dir}/ssh-agy-bridge.mjs`,
    });
  });
});
