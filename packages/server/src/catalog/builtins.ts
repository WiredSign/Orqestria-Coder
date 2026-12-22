/** Shipped catalog identities. This module reads only application-owned release assets. */
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Runtime } from '../runtime.ts';
import type { CatalogTeam } from './service.ts';
import { GAME_ENGINE_SKILL_NAMES } from '../specialists/gameEngines.ts';
import { ALL_DESIGN_SKILL_NAMES } from '../designSkills.ts';
import { GAME_STUDIO_SKILL_NAMES } from '../gameStudioSkills.ts';
import { DEFAULT_TEAM, EARLIER_DEFAULT_AVATAR, type DefaultMember, type SkillRule } from '../defaultTeam.ts';
import { layout } from '../layout.ts';
import { BUILT_IN_KEYS, builtInWorkflow } from '../workflow/steps.ts';
import { digest, safePath, type Bundle, type FileRef } from './bundle.ts';
import { BUILTIN_TEAM_PRESETS } from './presets.ts';

export const builtinAgentSlug = (name: string): string => name.toLowerCase();
export const builtinSkillAssignedOnly = (name: string): boolean => GAME_ENGINE_SKILL_NAMES.has(name)
  || ALL_DESIGN_SKILL_NAMES.some((skill) => skill === name)
  || GAME_STUDIO_SKILL_NAMES.some((skill) => skill === name);
export function builtinAgentProfile(member: DefaultMember): Bundle['entities']['agents'][number]['profile'] {
  return {
    name: member.name, role: member.role, persona: { ...member.persona },
    provider: member.provider, preferredModel: member.preferredModel,
    modelSelection: 'auto',
    preferredEffort: member.preferredEffort, fallbackModels: [...member.fallbackModels],
    fallbackEngines: member.fallbackEngines.map((engine) => ({ ...engine })),
  };
}
export function builtinAgentSkills(member: DefaultMember): Bundle['entities']['agents'][number]['skills'] {
  const rules: readonly SkillRule[] = 'skills' in member ? member.skills : [];
  return [...new Map(rules.map((rule) => [rule.name, { skillId: `skill-${rule.name}`, mode: rule.mode }])).values()];
}
export function builtinSkillNames(): string[] {
  const catalog = JSON.parse(readFileSync(join(layout.builtinSkillDir, 'templates.json'), 'utf8')) as {
    defaults?: string[]; assignedOnly?: string[]; templates?: Array<{ skills: Array<string | { name: string }> }>;
  };
  const registered = new Set([
    ...(catalog.defaults ?? []),
    ...(catalog.assignedOnly ?? []),
    ...(catalog.templates ?? []).flatMap((t) => t.skills.map((s) => (typeof s === 'string' ? s : s.name))),
    ...DEFAULT_TEAM.flatMap((m) => m.skills.map((s) => s.name)),
  ]);
  return readdirSync(layout.builtinSkillDir).filter((name) => registered.has(name) && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)
    && existsSync(join(layout.builtinSkillDir, name, 'SKILL.md'))).sort();
}
export function builtinSkillFiles(name: string): { files: FileRef[]; blobs: Record<string, string> } {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) throw new Error('Invalid builtin skill identity'); // i18n-ignore: internal invariant.
  const root = join(layout.builtinSkillDir, name), files: FileRef[] = [], blobs: Record<string, string> = {};
  const visit = (directory: string, prefix = '') => {
    for (const filename of readdirSync(directory).sort()) {
      const path = prefix + filename;
      if (!safePath(path)) continue;
      const absolute = join(directory, filename), stat = lstatSync(absolute);
      if (stat.isSymbolicLink()) throw new Error('Builtin skill must not contain symlinks'); // i18n-ignore: internal invariant.
      if (stat.isDirectory()) visit(absolute, `${path}/`);
      else if (stat.isFile()) {
        const bytes = readFileSync(absolute), hash = digest(bytes);
        blobs[hash] = bytes.toString('base64');
        files.push({ path, blob: hash, executable: !!(stat.mode & 0o111) });
      }
    }
  };
  visit(root);
  return { files, blobs };
}
export function builtinAvatar(member: DefaultMember): { avatar: Bundle['entities']['agents'][number]['avatar']; blobs: Record<string, string> } {
  const image = join(layout.uiDir, member.avatarUrl);
  const bytes = readFileSync(existsSync(image) ? image : join(layout.root, 'packages/ui/assets', member.avatarUrl));
  const hash = digest(bytes);
  const mediaType = member.avatarUrl.endsWith('.jpg') ? 'image/jpeg' : member.avatarUrl.endsWith('.webp') ? 'image/webp' : 'image/png';
  return { avatar: { blob: hash, mediaType }, blobs: { [hash]: bytes.toString('base64') } };
}

export type BuiltinIdentity = { kind: 'skills' | 'agents' | 'teams' | 'workflows'; key: string; id: string; origin: string };
export function builtinIdentities(): BuiltinIdentity[] {
  return [
    ...builtinSkillNames().map((key) => ({ kind: 'skills' as const, key, id: `skill-${key}`, origin: `orqestria-builtin-skill-${key}` })),
    ...DEFAULT_TEAM.map((member) => { const key = builtinAgentSlug(member.name); return { kind: 'agents' as const, key, id: `agent-${key}`, origin: `orqestria-builtin-agent-${key}` }; }),
    ...BUILTIN_TEAM_PRESETS.map(({ id: key }) => ({ kind: 'teams' as const, key, id: `team-${key}`, origin: `orqestria-builtin-team-${key}` })),
    ...BUILT_IN_KEYS.map((key) => ({ kind: 'workflows' as const, key, id: `workflow-${key}`, origin: `orqestria-builtin-workflow-${key}` })),
  ];
}
export function builtinPackageId(identity: BuiltinIdentity): string {
  return `orqestria-${identity.kind.slice(0, -1)}-${identity.key}`;
}
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, child: unknown) => child && typeof child === 'object' && !Array.isArray(child)
    ? Object.fromEntries(Object.entries(child).sort(([a], [b]) => a.localeCompare(b))) : child);
}
const same = (left: unknown, right: unknown) => canonical(left) === canonical(right);

/** An origin is a claim, never authority. Bind it to the shipped definition and all dependencies. */
export function verifiedBuiltinEntities(bundle: Bundle): Map<string, BuiltinIdentity> {
  const definitions = new Map(builtinIdentities().map((identity) => [identity.id, identity]));
  const verified = new Map<string, BuiltinIdentity>();
  for (const kind of ['skills', 'agents', 'teams', 'workflows'] as const) {
    for (const entity of bundle.entities[kind]) {
      const identity = definitions.get(entity.id);
      if (!identity || identity.kind !== kind || entity.origin !== identity.origin) continue;
      let matches = false;
      if (kind === 'skills' && 'files' in entity) {
        matches = entity.name === identity.key && (!builtinSkillAssignedOnly(entity.name) || entity.agentScope === 'assigned') && same([...entity.files].sort((a, b) => a.path.localeCompare(b.path)),
          [...builtinSkillFiles(identity.key).files].sort((a, b) => a.path.localeCompare(b.path)));
      } else if (kind === 'agents' && 'profile' in entity) {
        const member = DEFAULT_TEAM.find((member) => builtinAgentSlug(member.name) === identity.key)!;
        matches = same(entity.profile, builtinAgentProfile(member)) && same(entity.avatar, builtinAvatar(member).avatar)
          && same(entity.skills, builtinAgentSkills(member)) && entity.skills.every((skill) => verified.get(skill.skillId)?.kind === 'skills');
      } else if (kind === 'teams' && 'agentIds' in entity) {
        const preset = BUILTIN_TEAM_PRESETS.find((preset) => preset.id === identity.key)!;
        const agentIds = preset.agentNames.map((name) => `agent-${builtinAgentSlug(name)}`);
        matches = same([...entity.agentIds].sort(), [...agentIds].sort()) && entity.agentIds.every((id) => verified.get(id)?.kind === 'agents');
      } else if (kind === 'workflows' && 'definition' in entity) {
        const key = BUILT_IN_KEYS.find((key) => key === identity.key)!;
        matches = same(entity.definition, { ...builtInWorkflow(key), defaultFor: [] });
      }
      if (matches) verified.set(entity.id, identity);
    }
  }
  return verified;
}

export interface CatalogPackageStatus {
  id: string;
  version: string;
  state: 'installed' | 'partial' | 'available';
  installed: number;
  total: number;
  attention: number;
}
type InventoryRuntime = Pick<Runtime, 'db' | 'skills' | 'agents' | 'workflows'>;
interface InventorySkill { id: string; name: string; origin: string; originPath: string | null; status: string; usable: number }
interface InventoryAsset { root: string; manifest: Array<{ path: string; hash: string; executable: boolean }> }

/** Read-only live snapshot. A receipt alone is never proof that an entity still exists. */
export class BuiltinInventory {
  readonly identities = builtinIdentities();
  readonly byId = new Map(this.identities.map((identity) => [identity.id, identity]));
  private readonly agentsByKey = new Map<string, string>();
  private readonly imported = new Map<string, string>();
  private readonly localCache = new Map<string, string | undefined>();
  private readonly graphCache = new Map<string, BuiltinIdentity[]>();
  private readonly liveAgents: ReturnType<InventoryRuntime['agents']['list']>;
  private readonly liveSkills: InventorySkill[];
  private readonly assets = new Map<string, InventoryAsset>();
  private readonly integrityCache = new Map<string, boolean>();
  private readonly liveWorkflows: ReturnType<InventoryRuntime['workflows']['list']>;
  private readonly runtime: InventoryRuntime;
  private readonly teams: CatalogTeam[];
  constructor(runtime: InventoryRuntime, teams: CatalogTeam[]) {
    this.runtime = runtime;
    this.teams = teams;
    const live = this.liveAgents = runtime.agents.list();
    // SkillRegistry.list/get may revoke trust after integrity checks. This public bridge
    // must remain read-only, so inspect its persisted state without those mutation hooks.
    this.liveSkills = runtime.db.prepare("SELECT id, name, origin, origin_path AS originPath, status, (trust='trusted' AND status='available' AND trusted_hash=content_hash) AS usable FROM skills").all() as unknown as InventorySkill[]; // i18n-ignore: internal SQL.
    const assets = runtime.db.prepare('SELECT skill_id, root, manifest FROM catalog_skill_assets').all() as Array<{ skill_id: string; root: string; manifest: string }>; // i18n-ignore: internal SQL.
    for (const asset of assets) this.assets.set(asset.skill_id, { root: asset.root, manifest: JSON.parse(asset.manifest) as InventoryAsset['manifest'] });
    this.liveWorkflows = runtime.workflows.list();
    const liveIds = new Set(live.map((agent) => agent.id));
    const events = runtime.db.prepare("SELECT payload FROM events WHERE type='agent.created'").all() as Array<{ payload: string }>; // i18n-ignore: internal SQL.
    for (const { payload } of events) {
      let original: { id?: string; name?: string; avatarUrl?: string; role?: string } | undefined;
      try { original = (JSON.parse(payload) as { agent?: typeof original }).agent; } catch { continue; }
      if (!original?.id || !liveIds.has(original.id)) continue;
      const member = DEFAULT_TEAM.find((member) => member.name === original?.name && (member.avatarUrl === original.avatarUrl || EARLIER_DEFAULT_AVATAR[member.name] === original.avatarUrl));
      if (member) this.agentsByKey.set(builtinAgentSlug(member.name), original.id);
    }
    // Older databases may predate creation events. A matching name alone is insufficient.
    for (const member of DEFAULT_TEAM) {
      const key = builtinAgentSlug(member.name);
      if (this.agentsByKey.has(key)) continue;
      const exact = live.find((agent) => agent.name === member.name && agent.avatarUrl === member.avatarUrl
        && agent.role === member.role && same(agent.persona, member.persona));
      if (exact) this.agentsByKey.set(key, exact.id);
    }
    const imported = runtime.db.prepare('SELECT origin, local_id FROM catalog_builtin_identity').all() as Array<{ origin: string; local_id: string }>; // i18n-ignore: internal SQL.
    for (const row of imported) this.imported.set(row.origin, row.local_id);
  }
  previousLocal(identity: BuiltinIdentity): string | undefined {
    return this.imported.get(identity.origin) ?? (identity.kind === 'skills'
      ? this.liveSkills.find((skill) => skill.origin === 'builtin' && skill.name === identity.key)?.id : undefined);
  }
  /** Existing identities survive customization and deactivation; missing files/rows do not. */
  local(identity: BuiltinIdentity): string | undefined {
    if (!this.localCache.has(identity.id)) this.localCache.set(identity.id, this.resolveLocal(identity));
    return this.localCache.get(identity.id);
  }
  private resolveLocal(identity: BuiltinIdentity): string | undefined {
    const r = this.runtime;
    if (identity.kind === 'agents') {
      const id = this.agentsByKey.get(identity.key) ?? this.imported.get(identity.origin);
      return id && this.liveAgents.some((agent) => agent.id === id) ? id : undefined;
    }
    if (identity.kind === 'skills') {
      const id = this.liveSkills.find((skill) => skill.origin === 'builtin' && skill.name === identity.key && skill.status === 'available')?.id ?? this.imported.get(identity.origin);
      if (!id) return undefined;
      try {
        const skill = this.liveSkills.find((skill) => skill.id === id);
        if (!skill) return undefined;
        return skill.status === 'available' && (!skill.originPath || this.regularFile(skill.originPath)) && this.assetPresent(id) ? id : undefined;
      } catch { return undefined; }
    }
    if (identity.kind === 'workflows') {
      const original = this.liveWorkflows.find((workflow) => workflow.key === identity.key && workflow.builtIn);
      if (original) return original.key;
      const id = this.imported.get(identity.origin);
      return id && this.liveWorkflows.some((workflow) => workflow.key === id) ? id : undefined;
    }
    const imported = this.imported.get(identity.origin);
    if (imported && this.teams.some((team) => team.id === imported)) return imported;
    const preset = BUILTIN_TEAM_PRESETS.find((preset) => preset.id === identity.key)!;
    const ids = preset.agentNames.map((name) => this.local(this.byId.get(`agent-${builtinAgentSlug(name)}`)!));
    if (ids.some((id) => !id)) return undefined;
    return this.teams.find((team) => same([...new Set(team.agentIds)].sort(), [...new Set(ids)].sort()))?.id;
  }
  private regularFile(path: string): boolean {
    try { const stat = lstatSync(path); return stat.isFile() && !stat.isSymbolicLink(); } catch { return false; }
  }
  private assetPresent(id: string): boolean {
    const asset = this.assets.get(id);
    if (!asset) return true;
    try {
      if (lstatSync(asset.root).isSymbolicLink()) return false;
      return asset.manifest.every((file) => {
        if (!safePath(file.path)) return false;
        let current = asset.root;
        for (const segment of file.path.split('/')) {
          current = join(current, segment);
          if (lstatSync(current).isSymbolicLink()) return false;
        }
        return this.regularFile(current);
      });
    } catch { return false; }
  }
  private assetIntact(id: string): boolean {
    if (this.integrityCache.has(id)) return this.integrityCache.get(id)!;
    const asset = this.assets.get(id);
    let intact = true;
    try {
      intact = !asset || (this.assetPresent(id) && asset.manifest.every((file) => {
        const path = join(asset.root, file.path), stat = lstatSync(path);
        return stat.size <= 8 * 1024 * 1024 && !!(stat.mode & 0o111) === file.executable && digest(readFileSync(path)) === file.hash;
      }));
    } catch { intact = false; }
    this.integrityCache.set(id, intact);
    return intact;
  }
  dependencies(identity: BuiltinIdentity): BuiltinIdentity[] {
    const cached = this.graphCache.get(identity.id);
    if (cached) return cached;
    const needed = new Map<string, BuiltinIdentity>();
    const visit = (item: BuiltinIdentity) => {
      if (needed.has(item.id)) return;
      needed.set(item.id, item);
      if (item.kind === 'agents') {
        const member = DEFAULT_TEAM.find((member) => builtinAgentSlug(member.name) === item.key)!;
        for (const skill of builtinAgentSkills(member)) {
          const dependency = this.byId.get(skill.skillId);
          if (dependency) visit(dependency);
        }
      } else if (item.kind === 'teams') {
        const preset = BUILTIN_TEAM_PRESETS.find((preset) => preset.id === item.key)!;
        for (const name of preset.agentNames) visit(this.byId.get(`agent-${builtinAgentSlug(name)}`)!);
      }
    };
    visit(identity);
    const graph = [...needed.values()];
    this.graphCache.set(identity.id, graph);
    return graph;
  }
  ready(identity: BuiltinIdentity): boolean {
    const id = this.local(identity);
    if (!id) return false;
    if (identity.kind === 'skills') return !!this.liveSkills.find((skill) => skill.id === id)?.usable && this.assetIntact(id);
    if (identity.kind === 'teams') {
      const team = this.teams.find((team) => team.id === id)!;
      return this.dependencies(identity).filter((item) => item.kind === 'agents').every((agent) => {
        const id = this.local(agent);
        return id && team.agentIds.includes(id);
      });
    }
    return true;
  }
  status(requests: Array<{ id: string; version: string }>): CatalogPackageStatus[] {
    const byPackage = new Map(this.identities.map((identity) => [builtinPackageId(identity), identity]));
    return requests.flatMap(({ id, version }) => {
      const identity = byPackage.get(id);
      if (!identity) return [];
      const graph = this.dependencies(identity);
      const installed = graph.filter((item) => !!this.local(item)).length;
      const attention = graph.filter((item) => item.kind === 'skills' && !!this.local(item) && !this.ready(item)).length;
      return [{ id, version, state: installed === graph.length ? 'installed' as const : installed > 0 ? 'partial' as const : 'available' as const, installed, total: graph.length, attention }];
    });
  }
}
