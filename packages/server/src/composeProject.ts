/** Bounded, static Compose composition. Reads only supplied snapshot files; never resolves env or executes Docker. */
import { posix } from 'node:path';
import type { TopologyFile, TopologyIssue } from './appTopology.ts';
import { object, yaml } from './topologyInventory.ts';
import { mergeComposeService } from './topologyCompose.ts';

type Doc = Record<string, unknown>;
type Report = (source: string, code: TopologyIssue['code']) => void;
export function composeReference(source: string, raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw || /[$\\\x00-\x1f]/.test(raw) || raw.includes('://') || posix.isAbsolute(raw)) return;
  const path = posix.normalize(posix.join(posix.dirname(source), raw));
  if (path === '..' || path.startsWith('../') || !/\.ya?ml$/.test(path)) return;
  return path;
}
/** Explicit references only: do not collect arbitrary repository YAML or environment files. */
export function composeReferences(file: TopologyFile): string[] {
  if (file.content.length > 1_000_000) return [];
  try {
    const doc = yaml(file.content);
    const refs = [
      ...(Array.isArray(doc.include) ? doc.include.slice(0, 100).filter(v => typeof v === 'string') : []),
      ...Object.values(object(doc.services)).slice(0, 100).map(s => object(object(s).extends).file),
    ];
    return [...new Set(refs.map(v => composeReference(file.path, v)).filter((v): v is string => Boolean(v)))];
  } catch { return []; }
}

export function composeProjects(files: readonly TopologyFile[], isRoot: (path: string) => boolean, report: Report): Array<{ path: string; services: Array<[string, unknown]>; sources: Map<string, string> }> {
  const available = new Map(files.slice(0, 200).map(f => [f.path, f]));
  const docs = new Map<string, Doc | null>();
  const covered = new Set<string>();
  const read = (path: string): Doc | undefined => {
    covered.add(path);
    if (docs.has(path)) return docs.get(path) ?? undefined;
    const file = available.get(path);
    if (!file) { report(path, 'unsupported'); docs.set(path, null); return; }
    if (file.content.length > 1_000_000) { report(path, 'limit'); docs.set(path, null); return; }
    try {
      const doc = yaml(file.content);
      if ((doc.services === undefined && !Array.isArray(doc.include)) || (doc.services !== undefined && (doc.services === null || typeof doc.services !== 'object' || Array.isArray(doc.services)))) throw new Error('Invalid Compose services');
      docs.set(path, doc); return doc;
    } catch { report(path, 'invalid'); docs.set(path, null); return; }
  };
  const candidates = files.filter(f => isRoot(f.path));
  const referenced = new Set<string>();
  const discovery = [...candidates];
  const discovered = new Set(candidates.map(f => f.path));
  for (let index = 0; index < discovery.length && index < 200; index++) {
    for (const path of composeReferences(discovery[index]!)) {
      referenced.add(path);
      if (discovered.has(path)) continue;
      discovered.add(path);
      const file = available.get(path);
      if (file) discovery.push(file);
    }
  }
  const roots = candidates.filter(f => !referenced.has(f.path));
  // Keep cyclic roots visible as partial instead of silently returning an empty successful scan.
  const selected = roots.length ? roots : candidates.slice(0, 1);
  const projects = [];
  for (const root of selected) {
    if (covered.has(root.path)) continue;
    const sources = new Map<string, string>();
    const services = new Map<string, unknown>();
    const resources = new Set<string>();
    const visited = new Set<string>();
    const rebaseBuild = (service: Doc, from: string): Doc => {
      const build = service.build;
      const context = typeof build === 'string' ? build : object(build).context;
      if (typeof context !== 'string') return service;
      if (context.includes('$') || context.includes('://') || posix.isAbsolute(context)) { report(from, 'unsupported'); return { ...service, build: undefined }; }
      const target = posix.normalize(posix.join(posix.dirname(from), context));
      if (target === '..' || target.startsWith('../')) { report(from, 'unsupported'); return { ...service, build: undefined }; }
      const relative = posix.relative(posix.dirname(root.path), target) || '.';
      return { ...service, build: typeof build === 'string' ? relative : { ...object(build), context: relative } };
    };
    const resolve = (path: string, name: string, chain: Set<string>): { service: Doc; provenance: string[] } | undefined => {
      const key = `${path}:${name}`;
      if (chain.has(key) || chain.size >= 30) { report(path, 'unsupported'); return; }
      const doc = read(path);
      const raw = object(doc?.services)[name];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { report(path, 'invalid'); return; }
      const service = rebaseBuild(object(raw), path);
      if (!service.extends) return { service, provenance: [path] };
      const ext = typeof service.extends === 'string' ? { service: service.extends } : object(service.extends);
      if (ext.file !== undefined && chain.size > 0 && path !== root.path) { report(path, 'unsupported'); return { service, provenance: [path] }; }
      const parentPath = ext.file === undefined ? path : composeReference(path, ext.file);
      if (!parentPath || typeof ext.service !== 'string') { report(path, 'unsupported'); return { service, provenance: [path] }; }
      const parent = resolve(parentPath, ext.service, new Set([...chain, key]));
      if (!parent || parent.service.extends) return { service, provenance: [path] };
      const merged = mergeComposeService(parent.service, service);
      if (!merged) { report(path, 'unsupported'); return { service, provenance: [path] }; }
      return { service: merged, provenance: [...new Set([path, ...parent.provenance])] };
    };
    const include = (path: string, chain: Set<string>) => {
      if (chain.has(path) || chain.size >= 30 || visited.size >= 200) { report(path, 'unsupported'); return; }
      if (visited.has(path)) { report(path, 'unsupported'); return; }
      visited.add(path);
      const doc = read(path);
      if (!doc) return;
      for (const type of ['networks', 'volumes', 'configs', 'secrets']) for (const name of Object.keys(object(doc[type]))) {
        const key = `${type}:${name}`;
        if (resources.has(key)) report(path, 'unsupported');
        resources.add(key);
      }
      const entries = Object.entries(object(doc.services));
      if (entries.length > 100) report(path, 'limit');
      for (const [name, raw] of entries.slice(0, 100)) {
        if (services.has(name)) { report(path, 'unsupported'); continue; }
        if (services.size >= 100) { report(root.path, 'limit'); break; }
        const resolved = resolve(path, name, new Set());
        services.set(name, resolved?.service ?? raw);
        sources.set(name, resolved?.provenance.join(' + ') ?? path);
      }
      if (doc.include !== undefined && !Array.isArray(doc.include)) report(path, 'unsupported');
      const refs = Array.isArray(doc.include) ? doc.include : [];
      if (refs.length > 100) report(path, 'limit');
      for (const raw of refs.slice(0, 100)) {
        const target = composeReference(path, raw);
        if (!target) { report(path, 'unsupported'); continue; }
        include(target, new Set([...chain, path]));
      }
    };
    include(root.path, new Set());
    for (const raw of services.values()) {
      const networks = object(raw).networks;
      const names = Array.isArray(networks) ? networks : Object.keys(object(networks));
      if (names.some(name => typeof name !== 'string' || (name !== 'default' && !resources.has(`networks:${name}`)))) report(root.path, 'unsupported');
    }
    projects.push({ path: root.path, services: [...services.entries()], sources });
    if (root === selected.at(-1)) selected.push(...candidates.filter(file => !covered.has(file.path)));
  }
  return projects;
}
