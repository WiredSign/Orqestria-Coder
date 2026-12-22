/**
 * Every server module is started by something: the runtime, the command, a repository script, or a process that runs
 * the file itself. This fails on a module that only its own tests import, so a mechanism cannot land on main written
 * and tested but never called. Wire it in, delete it, or (a file a process starts by its path) mark it
 * `// entry-point: <how it is started>`. The modules that were unwired when the guard came are in
 * unwiredModules.baseline.json, a list that only shrinks: remove an entry when its module is wired or gone.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { importSpecifiers, isMarkedEntry, unreachedModules } from './moduleReach.ts';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const SERVER_SRC = 'packages/server/src';
const SCRIPTS = 'scripts';
/** What the runtime and other packages start the server by (package.json `start` and `exports`). */
const ENTRIES = [`${SERVER_SRC}/main.ts`, `${SERVER_SRC}/index.ts`];
const BASELINE = fileURLToPath(new URL('./unwiredModules.baseline.json', import.meta.url));
const HINT = 'Nothing starts these modules. Call them from the runtime, delete them, or mark a file that a process '
  + 'starts by its path with `// entry-point: <how it is started>`.';

/** The TypeScript files under `folder` (a path from the repository root), by that path with forward slashes. */
function typescriptFiles(folder: string, recursive: boolean): Array<[string, string]> {
  return (readdirSync(join(REPO, folder), { recursive }) as string[])
    .map((file) => file.replaceAll('\\', '/'))
    .filter((file) => file.endsWith('.ts') && !file.endsWith('.d.ts') && !file.includes('/assets/') && !file.includes('node_modules/'))
    .map((file) => [`${folder}/${file}`, readFileSync(join(REPO, folder, file), 'utf8')]);
}

describe('no server module is left unwired', () => {
  const server = typescriptFiles(SERVER_SRC, true);
  const scripts = typescriptFiles(SCRIPTS, false);
  const unreached = unreachedModules(new Map([...server, ...scripts]), [...ENTRIES, ...scripts.map(([file]) => file)], { '@orqestria/server': `${SERVER_SRC}/index.ts` });
  const baseline = JSON.parse(readFileSync(BASELINE, 'utf8')) as string[];

  it('an entry point reaches every module of the server', () => {
    expect(unreached.filter((file) => !baseline.includes(file)), HINT).toEqual([]);
  });

  it('the baseline lists only modules that are still unwired', () => {
    expect(baseline.filter((file) => !unreached.includes(file)), 'Remove these entries from test/unwiredModules.baseline.json').toEqual([]);
  });
});

describe('unreachedModules', () => {
  const kitchen = (extra: Record<string, string> = {}) => new Map(Object.entries({
    'kitchen/service.ts': "import { plate } from './pass.ts';\nimport type { Ticket } from './ticket';\nexport const serve = (t: Ticket) => plate(t);",
    'kitchen/pass.ts': "export { plate } from './plating/index.ts';",
    'kitchen/plating/index.ts': 'export const plate = (x: unknown) => x;',
    'kitchen/ticket.ts': 'export interface Ticket { table: number }',
    ...extra,
  }));

  it('follows imports, re-exports, type imports and folder indexes from the entry', () => {
    expect(unreachedModules(kitchen(), ['kitchen/service.ts'])).toEqual([]);
  });

  it('names a module that only a test would import', () => {
    const sources = kitchen({ 'kitchen/allergenGate.ts': "import { plate } from './pass.ts';\nexport const gate = plate;" });
    expect(unreachedModules(sources, ['kitchen/service.ts'])).toEqual(['kitchen/allergenGate.ts']);
  });

  it('names two unwired modules that import only each other', () => {
    const sources = kitchen({
      'kitchen/tasting.ts': "import { score } from './scorecard.ts';\nexport const taste = score;",
      'kitchen/scorecard.ts': "import { taste } from './tasting.ts';\nexport const score = () => taste;",
    });
    expect(unreachedModules(sources, ['kitchen/service.ts'])).toEqual(['kitchen/scorecard.ts', 'kitchen/tasting.ts']);
  });

  it('takes a file a process starts by its path as an entry, with what it imports', () => {
    const sources = kitchen({
      'kitchen/dishwasher.ts': "// entry-point: the kitchen starts it as a worker thread\nimport { rack } from './rack.ts';\nrack();",
      'kitchen/rack.ts': 'export const rack = () => undefined;',
    });
    expect(unreachedModules(sources, ['kitchen/service.ts'])).toEqual([]);
  });

  it('reaches a module through a package name and a lazy import', () => {
    const sources = kitchen({
      'tools/stocktake.ts': "import { serve } from '@kitchen/core';\nconst late = await import('../kitchen/cellar.ts');\nexport { serve, late };",
      'kitchen/cellar.ts': 'export const bottles = 12;',
    });
    expect(unreachedModules(sources, ['tools/stocktake.ts'], { '@kitchen/core': 'kitchen/service.ts' })).toEqual([]);
  });
});

describe('importSpecifiers', () => {
  it('reads an import that spans lines and a bare import', () => {
    expect(importSpecifiers("import {\n  a,\n  b,\n} from './ab.ts';\nimport './setup.ts';")).toEqual(['./ab.ts', './setup.ts']);
  });

  it('leaves an import quoted in a comment alone', () => {
    expect(importSpecifiers("// import { old } from './old.ts';\n/**\n * import { doc } from './doc.ts';\n */\nconst x = 1;")).toEqual([]);
  });
});

describe('isMarkedEntry', () => {
  it('wants a reason after the mark', () => {
    expect(isMarkedEntry('// entry-point: agy starts it over stdio\n')).toBe(true);
    expect(isMarkedEntry('// entry-point:\n')).toBe(false);
    expect(isMarkedEntry("const text = '// entry-point: no';")).toBe(false);
  });
});
