/** Static, bounded discovery. Never runs configuration, loads env files or stores raw YAML. */
import { posix } from 'node:path';
import { buildAppSurface, type AppSurfaceKind, type AppSurfaceNodeView, type AppSurfaceView, type AppSurfaceFindingInput } from './appSurface.ts';
import type { ProjectComponent } from './security.ts';

import { workspaceInventory } from './topologyInventory.ts';
import { configuredConnections } from './topologyCompose.ts';
import { attachSourceLayers, isCodeManifest } from './sourceTopology.ts';
import { attachProjectModules } from './projectModules.ts';
import { composeProjects } from './composeProject.ts';
export type TopologyFile = { path: string; content: string };
export type TopologyIssue = NonNullable<AppSurfaceView['issues']>[number];
export interface AppTopology {
  nodes: AppSurfaceView['nodes'];
  edges: AppSurfaceView['edges'];
  issues: TopologyIssue[];
  inventories: Record<string, ProjectComponent[]>;
}
export const isComposeFile = (path: string): boolean => /(?:^|\/)(?:docker-)?compose(?:[.-][^/]+)?\.ya?ml$/.test(path);
const manifests = new Set(['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'composer.json', 'composer.lock', 'requirements.txt', 'pyproject.toml', 'Cargo.lock']);
const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const rank = { critical: 0, high: 1, medium: 2, low: 3 };
const idPart = (value: string) => encodeURIComponent(value);

function imageKind(image: unknown, command: unknown): { kind: AppSurfaceKind; tech: string | null } {
  const product = typeof image === 'string' ? image.split('@')[0]!.split('/').at(-1)!.split(':')[0]!.toLowerCase() : '';
  const db: Record<string, string> = { postgres: 'PostgreSQL', postgresql: 'PostgreSQL', mysql: 'MySQL', mariadb: 'MariaDB', mongo: 'MongoDB', redis: 'Redis', valkey: 'Valkey', memcached: 'Memcached' };
  if (Object.hasOwn(db, product)) return { kind: 'database', tech: db[product]! };
  if (['rabbitmq', 'kafka', 'nats', 'redpanda'].includes(product)) return { kind: 'queue', tech: product };
  if (['nginx', 'traefik', 'haproxy', 'caddy', 'envoy'].includes(product)) return { kind: 'gateway', tech: product };
  const cmd = typeof command === 'string' ? command : Array.isArray(command) ? command.filter(v => typeof v === 'string').join(' ') : '';
  return { kind: /(?:queue:work|\bcelery\b.*\bworker\b|\bsidekiq\b|\brq\s+worker\b)/.test(cmd) ? 'worker' : 'service', tech: null };
}
function exposure(service: Record<string, unknown>, invalid: () => void): AppSurfaceNodeView['exposure'] {
  if (service.network_mode || service.ports === undefined) return 'unknown';
  if (!Array.isArray(service.ports)) { invalid(); return 'unknown'; }
  const states: AppSurfaceNodeView['exposure'][] = [];
  for (const port of service.ports.slice(0, 100)) {
    let host: string | undefined;
    if (typeof port === 'string' || typeof port === 'number') {
      const value = String(port);
      if (value.includes('$')) { invalid(); states.push('unknown'); continue; }
      const match = /^(?:(\[[0-9a-fA-F:]+\]|[0-9.]+):)?(?:(\d+(?:-\d+)?):)?(\d+(?:-\d+)?)(?:\/(?:tcp|udp|sctp))?$/.exec(value);
      if (!match) { invalid(); states.push('unknown'); continue; }
      // Two numeric fields mean host-port:container-port, not host-IP:container-port.
      host = match[1]?.includes('.') || match[1]?.startsWith('[') ? match[1] : undefined;
    } else {
      const p = record(port);
      if (!['string', 'number'].includes(typeof p.target) ||
          (p.published !== undefined && !['string', 'number'].includes(typeof p.published)) ||
          (p.host_ip !== undefined && typeof p.host_ip !== 'string') ||
          !/^\d+(?:-\d+)?$/.test(String(p.target)) ||
          (p.published !== undefined && !/^\d+(?:-\d+)?$/.test(String(p.published)))) {
        invalid(); states.push('unknown'); continue;
      }
      host = p.host_ip as string | undefined;
    }
    if (host && (/^127\./.test(host) || host === '::1' || host === '[::1]')) states.push('local');
    else states.push('host'); // A host bind is not a claim of public internet exposure.
  }
  if (service.ports.length > 100) { invalid(); return 'unknown'; }
  if (states.includes('unknown')) return 'unknown';
  return states.includes('host') ? 'host' : states.length ? 'local' : 'unknown';
}

export function extractAppTopology(files: readonly TopologyFile[], parseComponents: (files: readonly TopologyFile[]) => ProjectComponent[], sourceFiles: readonly TopologyFile[] = []): AppTopology {
  const result: AppTopology = { nodes: [], edges: [], issues: [], inventories: {} };
  const issue = (source: string, code: TopologyIssue['code']) => {
    if (!result.issues.some(i => i.source === source && i.code === code)) result.issues.push({ source, code });
  };
  const groups = new Map<string, TopologyFile[]>();
  for (const file of files.slice(0, 200)) {
    if (file.content.length > 1_000_000) { issue(file.path, 'limit'); continue; }
    if (!manifests.has(posix.basename(file.path)) && !isCodeManifest(file.path)) continue;
    if (file.path.endsWith('.json') || file.path.endsWith('composer.lock')) {
      try { JSON.parse(file.content); } catch { issue(file.path, 'invalid'); continue; }
    }
    const dir = posix.dirname(file.path);
    groups.set(dir, [...(groups.get(dir) ?? []), file]);
  }
  if (files.length > 200) issue('.', 'limit');
  const sharedInventory = (dir: string | undefined, group: TopologyFile[]) =>
    group.some(f => posix.basename(f.path) === 'package.json' && Boolean(record(JSON.parse(f.content)).workspaces)) ||
    (dir !== undefined && group.some(f => ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'].includes(posix.basename(f.path))) &&
      [...groups.keys()].some(child => child !== dir && (dir === '.' || child.startsWith(`${dir}/`))));
  const used = new Set<string>();
  const sourceOwners = new Map<string, string[]>();
  const add = (id: string, name: string, kind: AppSurfaceKind, tech: string | null, source: string, dir?: string, exp: AppSurfaceNodeView['exposure'] = 'unknown') => {
    const group = dir === undefined ? [] : groups.get(dir) ?? [];
    const workspace = sharedInventory(dir, group);
    const localLock = group.some(f => ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'].includes(posix.basename(f.path)));
    const owned = dir === undefined || (localLock && !workspace) ? undefined : workspaceInventory(dir, files.slice(0, 200), source => issue(source, 'unsupported'));
    const local = workspace ? [] : parseComponents(group).filter(c => !c.dev);
    const components = owned === undefined ? local : [...local.filter(c => c.ecosystem !== 'npm'), ...owned];
    if (workspace) issue(group[0]!.path, 'unsupported');
    const node: AppSurfaceNodeView = { id, name, kind, tech, source, evidence: 'declared', packages: [], exposure: exp, findingIds: [], severity: null };
    result.nodes.push(node);
    if (dir !== undefined) sourceOwners.set(dir, [...(sourceOwners.get(dir) ?? []), id]);
    result.inventories[id] = components;
    if (dir !== undefined && groups.has(dir)) used.add(dir);
    const layers = buildAppSurface({ projectId: '', projectName: '', components, findings: [] });
    const childIds = new Set(layers.nodes.filter(n => n.kind !== 'internet').map(n => n.id));
    for (const layer of layers.nodes) {
      if (!childIds.has(layer.id)) continue;
      result.nodes.push({ ...layer, id: `${id}/${layer.id}`, parentId: id, exposure: 'unknown', source: group[0]?.path ?? source, evidence: 'inferred' });
    }
    for (const edge of layers.edges) {
      if (!childIds.has(edge.from) || !childIds.has(edge.to) || edge.kind === 'hosts') continue;
      result.edges.push({ ...edge, from: `${id}/${edge.from}`, to: `${id}/${edge.to}`, evidence: 'inferred', source: group[0]?.path ?? source });
    }
  };
  for (const project of composeProjects(files.slice(0, 200), isComposeFile, issue)) {
    const file = { path: project.path };
    const services = project.services;
    const ids = new Map<string, string>();
    for (const [name, raw] of services.slice(0, 100)) {
      if (name.length > 200 || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name) || raw === null || typeof raw !== 'object' || Array.isArray(raw)) { issue(file.path, 'invalid'); continue; }
      const service = record(raw);
      if (service.extends || service.network_mode || service.profiles || record(service.build).dockerfile) issue(file.path, 'unsupported');
      const id = `compose:${idPart(file.path)}:${idPart(name)}`;
      ids.set(name, id);
      const build = typeof service.build === 'string' ? service.build : record(service.build).context;
      let dir: string | undefined;
      if (typeof build === 'string') {
        const normalized = posix.normalize(posix.join(posix.dirname(file.path), build));
        if (build.includes('$') || build.includes('://') || build.startsWith('/') || normalized === '..' || normalized.startsWith('../')) issue(file.path, 'unsupported');
        else dir = normalized;
      } else if (service.build) issue(file.path, 'unsupported');
      const typed = imageKind(service.image, service.command);
      add(id, name, typed.kind, typed.tech, project.sources.get(name) ?? file.path, dir, exposure(service, () => issue(file.path, 'invalid')));
    }
    for (const edge of configuredConnections(services, () => issue(file.path, 'unsupported'))) {
      const from = ids.get(edge.from);
      const to = ids.get(edge.to);
      if (from && to) result.edges.push({ from, to, kind: 'flow', evidence: 'declared', source: project.sources.get(edge.from) ?? file.path, atRisk: false });
    }
    for (const [name, raw] of services.slice(0, 100)) {
      const from = ids.get(name);
      if (!from) continue;
      const deps = record(raw).depends_on;
      const targets = Array.isArray(deps) ? deps : Object.keys(record(deps));
      for (const target of targets.slice(0, 100)) {
        const to = typeof target === 'string' ? ids.get(target) : undefined;
        if (to) result.edges.push({ from, to, kind: 'dependency', evidence: 'declared', source: project.sources.get(name) ?? file.path, atRisk: false });
        else issue(file.path, 'unsupported');
      }
    }
  }
  for (const [dir, group] of groups) {
    if (used.has(dir)) continue;
    if (sharedInventory(dir, group)) { issue(group[0]!.path, 'unsupported'); continue; }
    // A shared root lock is an inventory, not an independently deployed service.
    if (dir === '.' && groups.size > 1 && !group.some(f => ['package.json', 'composer.json', 'pyproject.toml', 'requirements.txt'].includes(posix.basename(f.path)))) { issue(group[0]!.path, 'unsupported'); continue; }
    add(`package:${idPart(dir)}`, dir, 'service', null, group[0]!.path, dir);
  }
  if (sourceFiles.length && !sourceOwners.has('.')) {
    const roots = [...sourceOwners.keys()];
    if (sourceFiles.some(f => !roots.some(root => f.path.startsWith(`${root}/`))))
      add('package:.', '.', 'service', null, '.', '.');
  }
  attachSourceLayers(result, sourceOwners, files, sourceFiles);
  attachProjectModules(result, sourceOwners, files.slice(0, 200), sourceFiles);
  return result;
}

/** Findings stay local to matching inventories; ambiguous ownership remains visible, unassigned. */
export function topologySurface(input: { projectId: string; projectName: string; topology: AppTopology; findings: readonly AppSurfaceFindingInput[] }): AppSurfaceView {
  const { topology } = input;
  const nodes = topology.nodes.map(n => ({ ...n, ...(n.name === '.' ? { name: input.projectName } : {}), findingIds: [] as string[], severity: null as AppSurfaceNodeView['severity'] }));
  const attach = (node: AppSurfaceNodeView, finding: AppSurfaceFindingInput) => {
    if (!node.findingIds.includes(finding.id)) node.findingIds.push(finding.id);
    if (!node.severity || rank[finding.severity] < rank[node.severity]) node.severity = finding.severity;
  };
  for (const f of input.findings) {
    if (f.status === 'resolved' || f.status === 'dismissed') continue;
    let assigned = false;
    for (const [serviceId, components] of Object.entries(topology.inventories)) {
      if (!components.some(c => !c.dev && c.name === f.packageName && (!f.ecosystem || c.ecosystem === f.ecosystem) && (!f.installedVersion || c.version === f.installedVersion))) continue;
      const owners = nodes.filter(n => n.parentId === serviceId && n.packages.includes(f.packageName));
      const targets = owners.length ? owners : nodes.filter(n => n.id === serviceId);
      for (const target of targets) attach(target, f);
      assigned ||= targets.length > 0;
    }
    if (!assigned) {
      let unknown = nodes.find(n => n.id === 'unassigned');
      if (!unknown) { unknown = { id: 'unassigned', kind: 'service', tech: null, packages: [], exposure: 'unknown', findingIds: [], severity: null }; nodes.push(unknown); }
      if (!unknown.packages.includes(f.packageName)) unknown.packages.push(f.packageName);
      attach(unknown, f);
    }
  }
  return { projectId: input.projectId, projectName: input.projectName, nodes, edges: topology.edges.map(e => ({ ...e, atRisk: nodes.some(n => (n.id === e.from || n.id === e.to || n.parentId === e.from || n.parentId === e.to) && n.findingIds.length > 0) })), issues: topology.issues };
}
