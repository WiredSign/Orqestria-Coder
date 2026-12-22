/**
 * Finds modules nothing starts: source files no entry point reaches through imports. A mechanism that is written and
 * unit-tested but never called protects nobody, and its green tests say otherwise. An entry point is a file the caller
 * names, or a file that a process starts by its path (a worker, a stdio bridge, a command) and that says so with
 * `// entry-point: <how it is started>`. Any import counts as an edge, a type import too: a module of types is used
 * when somebody uses its types.
 * A heuristic on purpose (no TypeScript AST), like keywordScan.ts. Used by unwiredModules.test.ts.
 */
import { posix } from 'node:path';

const MARK = /^\s*\/\/\s*entry-point:\s*\S/m;
/** `import … from '…'`, `export … from '…'`, `import '…'` and `import('…')`, over line breaks; the specifier is the capture. */
const SPECIFIER = /\b(?:import|export)\b[^;'"`]*?\bfrom\s*['"]([^'"\n]+)['"]|\bimport\s*['"]([^'"\n]+)['"]|\bimport\(\s*['"]([^'"\n]+)['"]\s*\)/g;
/** A line that is only a comment: an import quoted in one is no edge. */
const COMMENT_LINE = /^\s*(?:\/\/|\/?\*)/;

/** The module specifiers a source file imports or re-exports. */
export function importSpecifiers(source: string): string[] {
  const code = source.split('\n').filter((line) => !COMMENT_LINE.test(line)).join('\n');
  return [...code.matchAll(SPECIFIER)].map((match) => (match[1] ?? match[2] ?? match[3])!);
}

/** True for a file a process starts by its path, by its own mark. */
export function isMarkedEntry(source: string): boolean {
  return MARK.test(source);
}

/**
 * The files of `sources` (posix path → content) that no entry reaches. `entries` are paths in `sources`; a marked
 * file is an entry too. A relative specifier resolves as written, with `.ts` added, or to the folder's `index.ts`;
 * any other specifier resolves through `packages` (a package name → the path of its entry file) or leaves the graph.
 */
export function unreachedModules(sources: ReadonlyMap<string, string>, entries: readonly string[], packages: Readonly<Record<string, string>> = {}): string[] {
  const resolveFrom = (file: string, specifier: string): string | undefined => {
    if (!specifier.startsWith('.')) return packages[specifier];
    const base = posix.join(posix.dirname(file), specifier);
    return [base, `${base}.ts`, posix.join(base, 'index.ts')].find((candidate) => sources.has(candidate));
  };
  const reached = new Set<string>();
  const queue = [...entries, ...[...sources].filter(([, source]) => isMarkedEntry(source)).map(([file]) => file)];
  while (queue.length > 0) {
    const file = queue.pop()!;
    const source = sources.get(file);
    if (source === undefined || reached.has(file)) continue;
    reached.add(file);
    for (const specifier of importSpecifiers(source)) {
      const target = resolveFrom(file, specifier);
      if (target) queue.push(target);
    }
  }
  return [...sources.keys()].filter((file) => !reached.has(file)).sort();
}
