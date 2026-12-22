/** Resolve only reachable runtime packages from a workspace importer, never the whole shared lock. */
import { load } from 'js-yaml';
import { posix } from 'node:path';
import type { ProjectComponent } from './security.ts';
import type { TopologyFile } from './appTopology.ts';

export const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
export function yaml(text: string): Record<string, unknown> {
  let events = 0;
  return object(load(text, { listener: () => { if (++events > 20_000) throw new Error('YAML limit'); } }));
}
const runtime = (value: unknown) => ({ ...object(object(value).dependencies), ...object(object(value).optionalDependencies) });
const validPath = (path: string) => !posix.isAbsolute(path) && path !== '..' && !path.startsWith('../');

export function workspaceInventory(dir: string, files: readonly TopologyFile[], partial: (source: string) => void): ProjectComponent[] | undefined {
  const candidates = files.filter(f => ['package-lock.json', 'pnpm-lock.yaml'].includes(posix.basename(f.path)) &&
    (posix.dirname(f.path) === '.' || dir === posix.dirname(f.path) || dir.startsWith(`${posix.dirname(f.path)}/`)))
    .sort((a, b) => posix.dirname(b.path).length - posix.dirname(a.path).length);
  for (const file of candidates) {
    if (file.content.length > 1_000_000) continue;
    const importer = posix.relative(posix.dirname(file.path), dir) || '.';
    const found = new Map<string, ProjectComponent>();
    const seen = new Set<string>();
    const add = (name: string, version: unknown) => {
      if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(version)) { partial(file.path); return; }
      found.set(`${name}@${version}`, { name, version, ecosystem: 'npm', sourceFile: file.path });
    };
    try {
      if (file.path.endsWith('.json')) {
        const packages = object(object(JSON.parse(file.content)).packages);
        const start = importer === '.' ? '' : importer;
        if (!Object.hasOwn(packages, start)) continue; // No evidence that this lock belongs to this workspace.
        const queue = [start];
        while (queue.length && seen.size < 5000) {
          const key = queue.shift()!;
          if (seen.has(key)) continue;
          seen.add(key);
          const pkg = object(packages[key]);
          if (pkg.link) {
            const target = typeof pkg.resolved === 'string' ? posix.normalize(pkg.resolved) : '..';
            if (validPath(target) && Object.hasOwn(packages, target)) queue.push(target);
            else partial(file.path);
            continue;
          }
          for (const name of Object.keys({ ...object(pkg.peerDependencies), ...runtime(pkg) })) {
            if (!/^(?:@[\w.-]+\/)?[\w.-]+$/.test(name)) { partial(file.path); continue; }
            let at = key;
            let resolved: string | undefined;
            for (;;) {
              const candidate = posix.join(at, 'node_modules', name);
              if (Object.hasOwn(packages, candidate)) { resolved = candidate; break; }
              if (!at || at === '.') break;
              at = posix.dirname(at);
              if (posix.basename(at) === 'node_modules') at = posix.dirname(at);
            }
            if (!resolved) { partial(file.path); continue; }
            const dep = object(packages[resolved]);
            if (!dep.link) add(typeof dep.name === 'string' ? dep.name : name, dep.version);
            queue.push(resolved);
          }
        }
        if (queue.length) partial(file.path);
      } else {
        const doc = yaml(file.content);
        const importers = object(doc.importers);
        if (!Object.hasOwn(importers, importer)) continue;
        const snapshots = object(doc.snapshots);
        const packages = object(doc.packages);
        const queue: Array<{ key: string; value: unknown; dir: string }> = [{ key: `importer:${importer}`, value: importers[importer], dir: importer }];
        while (queue.length && seen.size < 5000) {
          const current = queue.shift()!;
          if (seen.has(current.key)) continue;
          seen.add(current.key);
          for (const [name, raw] of Object.entries(runtime(current.value))) {
            const ref = typeof raw === 'string' ? raw : object(raw).version;
            if (typeof ref !== 'string') { partial(file.path); continue; }
            if (ref.startsWith('link:')) {
              const target = posix.normalize(posix.join(current.dir, ref.slice(5)));
              if (validPath(target) && Object.hasOwn(importers, target)) queue.push({ key: `importer:${target}`, value: importers[target], dir: target });
              else partial(file.path);
              continue;
            }
            const version = ref.split('(')[0]!;
            const key = `${name}@${ref}`;
            if (!Object.hasOwn(packages, `${name}@${version}`) && !Object.hasOwn(packages, key)) { partial(file.path); continue; }
            add(name, version);
            if (Object.hasOwn(snapshots, key)) queue.push({ key, value: snapshots[key], dir: current.dir });
            else partial(file.path); // Older lock formats need their own resolver; direct ownership is still known.
          }
        }
        if (queue.length) partial(file.path);
      }
      return [...found.values()];
    } catch { partial(file.path); return undefined; }
  }
  return undefined;
}
