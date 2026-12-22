import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { rolldown } from 'rolldown';
import { expect, it } from 'vitest';

it('loads YAML from the packaged topology code without workspace node_modules', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orqestria-topology-bundle-'));
  const file = join(dir, 'inventory.mjs');
  const bundle = await rolldown({ input: resolve('src/topologyInventory.ts'), platform: 'node', external: [/^node:/] });
  try {
    await bundle.write({ file, format: 'esm', minify: true });
    const run = spawnSync(process.execPath, ['--input-type=module', '-e',
      `const { yaml } = await import(${JSON.stringify(pathToFileURL(file).href)}); console.log(JSON.stringify(yaml('service: api')));`],
    { cwd: dir, encoding: 'utf8', env: { ...process.env, NODE_PATH: '' } });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ service: 'api' });
  } finally {
    await bundle.close();
    // Only this test's generated JavaScript exists here; no runtime or database is created.
    rmSync(dir, { recursive: true, force: true });
  }
});
