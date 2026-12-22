/** The shipped extension specialist and adoption reviewer, resolved by provenance. */
import { getLocale } from '@orqestria/i18n';
import { SYSTEM_OFF_AGENTS_KEY, type Agent } from '../agents.ts';
import { transaction } from '../db.ts';
import { DEFAULT_TEAM, seedDefaultMember, type DefaultMember } from '../defaultTeam.ts';
import type { Runtime } from '../runtime.ts';
import { BuiltinInventory, builtinAgentSlug } from './builtins.ts';

export const FOUNDATION_EXPERT_NAMES = ['Bram', 'Yara'] as const;
export type FoundationExpertDependencies = Pick<Runtime, 'db' | 'agents' | 'skills' | 'workflows' | 'projects'>;
const PROJECT_KEY = 'foundationExperts';

/** A human mention can address a renamed built-in; an unrelated agent with the same name cannot. */
export function isFoundationExpert(deps: FoundationExpertDependencies, agentId: string): boolean {
  const inventory = new BuiltinInventory(deps, []);
  return FOUNDATION_EXPERT_NAMES.some(name => inventory.local(inventory.byId.get(`agent-${builtinAgentSlug(name)}`)!) === agentId);
}

/** Installation is atomic. Existing profiles, models, skill choices and global disables are untouched. */
export function ensureFoundationExperts(deps: FoundationExpertDependencies, actor: string): Agent[] {
  return transaction(deps.db, () => {
    const inventory = new BuiltinInventory(deps, []);
    return FOUNDATION_EXPERT_NAMES.map((canonicalName) => {
      const identity = inventory.byId.get(`agent-${builtinAgentSlug(canonicalName)}`)!;
      const existing = inventory.local(identity);
      if (existing) return deps.agents.get(existing);
      const member = DEFAULT_TEAM.find((candidate) => candidate.name === canonicalName)!;
      const taken = new Set(deps.agents.list().map((agent) => agent.name.toLowerCase()));
      let name = canonicalName as string, suffix = 2;
      while (taken.has(name.toLowerCase())) name = `${canonicalName} (${new Intl.NumberFormat(getLocale()).format(suffix++)})`;
      const added = seedDefaultMember(deps, { ...member, name } as DefaultMember, actor);
      // Made now, for the project that attaches them: the other projects' teams do not change by themselves.
      deps.agents.keepToProject(added.id, null, actor);
      deps.db.prepare('INSERT OR REPLACE INTO catalog_builtin_identity (origin, kind, local_id) VALUES (?, ?, ?)') // i18n-ignore: internal SQL.
        .run(identity.origin, identity.kind, added.id);
      return added;
    });
  });
}

/** Add the pair once, by exact IDs. A later project opt-out is never undone by another chat. */
export function attachFoundationExperts(deps: FoundationExpertDependencies, projectId: string, actor: string): Agent[] {
  return transaction(deps.db, () => {
    const project = deps.projects.get(projectId);
    if (project.settings[PROJECT_KEY]) return projectFoundationExperts(deps, projectId);
    const experts = ensureFoundationExperts(deps, actor), ids = new Set(experts.map((agent) => agent.id));
    const settings = deps.projects.get(projectId).settings;
    const without = (key: string) => Array.isArray(settings[key]) ? (settings[key] as unknown[]).filter((id) => typeof id === 'string' && !ids.has(id)) : [];
    deps.projects.update(projectId, { settings: { ...settings, inactiveAgentIds: without('inactiveAgentIds'), [SYSTEM_OFF_AGENTS_KEY]: without(SYSTEM_OFF_AGENTS_KEY),
      [PROJECT_KEY]: { agentIds: [...ids] } } }, actor);
    return experts;
  });
}

/** Read the recorded identities without installing, repairing or activating anything. */
export function projectFoundationExperts(deps: Pick<FoundationExpertDependencies, 'projects' | 'agents'>, projectId: string): Agent[] {
  const stored = deps.projects.get(projectId).settings[PROJECT_KEY] as { agentIds?: unknown } | undefined;
  const ids = Array.isArray(stored?.agentIds) ? new Set(stored.agentIds.filter((id): id is string => typeof id === 'string')) : new Set<string>();
  return deps.agents.list().filter((agent) => ids.has(agent.id));
}
