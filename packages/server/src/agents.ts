/**
 * The single global AI team (MASTER-PRD "Structure"): agents are available in every project, but
 * an agent's identity never implies shared memory between projects. Agent events are global
 * (project_id null). Persona fields follow ContentTrail's agent schema (CONTENTTRAIL-AUDIT.md
 * item 6) plus the provider and model policy ContentTrail lacked.
 */
import { randomUUID } from 'node:crypto';
import { m } from '@orqestria/i18n';
import type { ProviderId } from '@orqestria/providers';
import { isUniqueViolation, now, transaction, type Db } from './db.ts';
import { DomainError } from './errors.ts';
import type { Engine } from './engines.ts';
import type { EventStore } from './events.ts';
import { revokeProjectLead } from './projectLead.ts';
import { SHIPPED_ROLE_KINDS } from './roleKinds.ts';
import { ROLE_KINDS, type RoleKind } from './workflow/templates.ts';

/** Existing configurations remain null until the person opts into a policy. */
export type AgentModelSelection = 'auto' | 'light' | 'balanced' | 'strong' | 'manual';

export interface AgentPersona {
  liveVoice?: 'juniper' | 'cove';
  expertise?: string;
  toneOfVoice?: string;
  /** ContentTrail's thinking DNA: the principles and mental models the agent decides by. */
  thinkingDna?: string;
  primaryObjective?: string;
  successCriteria?: string;
  mustDo?: string;
  mustNotDo?: string;
}

export interface Agent {
  id: string;
  name: string;
  role: string;
  /**
   * The kinds of work it covers, which Auto allocation ranks it by (workflow/templates.ts roleScore),
   * as whoever made or edited it set them; null (or absent, on an agent built in code) takes the shipped role's (agentRoleKinds).
   */
  roleKinds?: RoleKind[] | null;
  persona: AgentPersona;
  avatarUrl: string | null;
  provider: ProviderId;
  preferredModel: string | null;
  modelSelection?: AgentModelSelection | null;
  fallbackModels: string[];
  /** The engines on other CLIs the agent falls back to, in order (engines.ts); the primary one is provider, preferredModel and preferredEffort. */
  fallbackEngines: Engine[];
  /**
   * The effort level the agent runs at (one of its model's ModelOption.efforts); null leaves it to
   * the CLI. Antigravity takes it in the model name, which a run builds from this level.
   */
  preferredEffort: string | null;
  active: boolean;
  /** 'cortex' for the Cortex system agent; null for a member of the team. */
  system: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectAgent extends Agent {
  /** True when the agent is active in this project (on by default until turned off in the project). */
  activeInProject: boolean;
}

const INACTIVE_AGENTS_KEY = 'inactiveAgentIds';
/**
 * The off agents the system left off in a project (a setup guess, an agent made for another project): a lead's staffing may
 * turn these on. Every other off agent is the person's choice, kept off by automation (AGENTS.md, owner 2026-11-05).
 */
export const SYSTEM_OFF_AGENTS_KEY = 'systemInactiveAgentIds';
const idsOf = (settings: Record<string, unknown>, key: string): string[] =>
  Array.isArray(settings[key]) ? (settings[key] as unknown[]).filter((id): id is string => typeof id === 'string') : [];
const setIds = (settings: Record<string, unknown>, key: string, ids: string[]): void => {
  if (ids.length) settings[key] = ids;
  else delete settings[key];
};
/** The agents chosen on the project's Security page to fix its findings first (projects.settings). */
const SECURITY_AGENTS_KEY = 'securityAgentIds';

export interface AgentInput {
  name: string;
  role: string;
  roleKinds?: RoleKind[] | null;
  persona?: AgentPersona;
  avatarUrl?: string | null;
  provider: ProviderId;
  preferredModel?: string | null;
  modelSelection?: AgentModelSelection | null;
  fallbackModels?: string[];
  fallbackEngines?: Engine[];
  preferredEffort?: string | null;
  active?: boolean;
}

interface AgentRow {
  id: string;
  name: string;
  role: string;
  role_kinds: string | null;
  persona: string;
  avatar_url: string | null;
  provider: ProviderId;
  preferred_model: string | null;
  model_selection: AgentModelSelection | null;
  fallback_models: string;
  fallback_engines: string;
  preferred_effort: string | null;
  active: number;
  system: string | null;
  created_at: string;
  updated_at: string;
}

export class AgentRegistry {
  private readonly db: Db;
  private readonly events: EventStore;

  constructor(db: Db, events: EventStore) {
    this.db = db;
    this.events = events;
  }

  create(input: AgentInput, actor: string): Agent {
    const id = randomUUID();
    const timestamp = now();
    try {
      return transaction(this.db, () => {
        this.db.prepare(`
          INSERT INTO agents (id, name, role, role_kinds, persona, avatar_url, provider, preferred_model, model_selection, fallback_models, fallback_engines, preferred_effort, active, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          id,
          input.name.trim(),
          input.role.trim(),
          storedKinds(input.roleKinds),
          JSON.stringify(input.persona ?? {}),
          input.avatarUrl ?? null,
          input.provider,
          input.preferredModel ?? null,
          input.modelSelection !== undefined ? input.modelSelection : Object.hasOwn(input, 'preferredModel') ? null : 'auto',
          JSON.stringify(input.fallbackModels ?? []),
          JSON.stringify(input.fallbackEngines ?? []),
          input.preferredEffort ?? null,
          input.active === false ? 0 : 1,
          timestamp,
          timestamp,
        );
        const agent = this.get(id);
        this.events.append({ projectId: null, type: 'agent.created', payload: { agent }, actor });
        return agent;
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw new DomainError('conflict', m.srv_chat_agent_name_taken({ name: input.name }));
      throw error;
    }
  }

  get(id: string): Agent {
    const row = this.db.prepare('SELECT * FROM agents WHERE id = ?').get(id) as AgentRow | undefined;
    if (!row) throw new DomainError('not_found', m.srv_chat_agent_not_found(), { agentId: id });
    return toAgent(row);
  }

  /** The team: system agents (Cortex) are not members and never show here. */
  list(): Agent[] {
    return (this.db.prepare('SELECT * FROM agents WHERE system IS NULL AND deleted_at IS NULL ORDER BY name').all() as unknown as AgentRow[]).map(toAgent);
  }

  /** IDs of agents turned off in this project only (stored in projects.settings.inactiveAgentIds). */
  inactiveInProject(projectId: string): Set<string> {
    const row = this.requireProject(projectId);
    const settings = JSON.parse(row.settings) as Record<string, unknown>;
    const raw = settings[INACTIVE_AGENTS_KEY];
    if (!Array.isArray(raw)) return new Set();
    return new Set(raw.filter((id): id is string => typeof id === 'string'));
  }

  /** Globally active team members that are also active in this project. */
  listForProject(projectId: string): Agent[] {
    const inactive = this.inactiveInProject(projectId);
    return this.list().filter((a) => a.active && !inactive.has(a.id));
  }

  /** Every globally active team member with whether it is active in this project. */
  projectAgents(projectId: string): ProjectAgent[] {
    const inactive = this.inactiveInProject(projectId);
    return this.list()
      .filter((a) => a.active)
      .map((a) => ({ ...a, activeInProject: !inactive.has(a.id) }));
  }

  /**
   * The agents that fix this project's security findings first: those chosen on its Security page.
   * Only agents active in the project count. With none chosen there are none, and a security fix
   * is allocated like any other work: the words of a role make no agent a security agent.
   */
  securityAgents(projectId: string): string[] {
    const raw = (JSON.parse(this.requireProject(projectId).settings) as Record<string, unknown>)[SECURITY_AGENTS_KEY];
    if (!Array.isArray(raw)) return [];
    const on = new Set(this.listForProject(projectId).map((a) => a.id));
    return raw.filter((id): id is string => typeof id === 'string' && on.has(id));
  }

  /** Chooses the project's security agents; one off in the project is turned on there. */
  setSecurityAgents(projectId: string, agentIds: string[], actor: string): string[] {
    return transaction(this.db, () => {
      for (const id of agentIds) this.get(id);
      const ids = [...new Set(agentIds)];
      const off = ids.filter((id) => this.inactiveInProject(projectId).has(id));
      if (off.length) this.activateInProject(projectId, off, actor);
      const settings = JSON.parse(this.requireProject(projectId).settings) as Record<string, unknown>;
      settings[SECURITY_AGENTS_KEY] = ids;
      this.db.prepare('UPDATE projects SET settings = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(settings), now(), projectId);
      this.events.append({ projectId, type: 'agent.security_set', payload: { agentIds: ids }, actor });
      return this.securityAgents(projectId);
    });
  }

  /** Turns the given agents on in this project only (leaves every other project untouched). */
  /** Turns agents on in this project: the person's choice, or a step they took (a lead they picked, a proposal they accepted). */
  activateInProject(projectId: string, agentIds: string[], actor: string): ProjectAgent[] {
    return transaction(this.db, () => {
      const row = this.requireProject(projectId);
      for (const id of agentIds) this.get(id);
      const settings = JSON.parse(row.settings) as Record<string, unknown>;
      const toActivate = new Set(agentIds);
      setIds(settings, INACTIVE_AGENTS_KEY, idsOf(settings, INACTIVE_AGENTS_KEY).filter((id) => !toActivate.has(id)));
      setIds(settings, SYSTEM_OFF_AGENTS_KEY, idsOf(settings, SYSTEM_OFF_AGENTS_KEY).filter((id) => !toActivate.has(id)));
      this.db.prepare('UPDATE projects SET settings = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(settings), now(), projectId);
      this.events.append({ projectId, type: 'agent.project_activated', payload: { agentIds }, actor });
      return this.projectAgents(projectId);
    });
  }

  /**
   * Automation's way to staff a project (a lead's catalog install): it turns on only agents that are on or that the
   * system left off; one the person turned off stays off and is reported back.
   */
  staffInProject(projectId: string, agentIds: string[], actor: string): { activated: string[]; keptOff: string[] } {
    return transaction(this.db, () => {
      const settings = JSON.parse(this.requireProject(projectId).settings) as Record<string, unknown>;
      const off = new Set(idsOf(settings, INACTIVE_AGENTS_KEY)), bySystem = new Set(idsOf(settings, SYSTEM_OFF_AGENTS_KEY));
      const ids = [...new Set(agentIds)];
      const keptOff = ids.filter((id) => off.has(id) && !bySystem.has(id));
      const activated = ids.filter((id) => !keptOff.includes(id));
      if (activated.some((id) => off.has(id))) this.activateInProject(projectId, activated.filter((id) => off.has(id)), actor);
      return { activated, keptOff };
    });
  }

  /**
   * Turns an agent off in this project only (it stays active in the global AI team and other projects). Off by the
   * system it stays a candidate a lead may staff; off by the person it is theirs, even when the system had left it off.
   */
  deactivateInProject(projectId: string, agentId: string, actor: string, options: { bySystem?: boolean } = {}): void {
    transaction(this.db, () => {
      const row = this.requireProject(projectId);
      this.get(agentId);
      const settings = JSON.parse(row.settings) as Record<string, unknown>;
      const current = idsOf(settings, INACTIVE_AGENTS_KEY);
      const system = idsOf(settings, SYSTEM_OFF_AGENTS_KEY).filter((id) => id !== agentId);
      if (options.bySystem && current.includes(agentId) && !idsOf(settings, SYSTEM_OFF_AGENTS_KEY).includes(agentId)) return; // Already the person's.
      setIds(settings, INACTIVE_AGENTS_KEY, current.includes(agentId) ? current : [...current, agentId]);
      setIds(settings, SYSTEM_OFF_AGENTS_KEY, options.bySystem ? [...system, agentId] : system);
      this.db.prepare('UPDATE projects SET settings = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(settings), now(), projectId);
      revokeProjectLead(this.db, this.events, projectId, agentId, actor);
      this.events.append({ projectId, type: 'agent.project_deactivated', payload: { agentId, ...(options.bySystem ? { bySystem: true } : {}) }, actor });
    });
  }

  /**
   * An agent made for one project (`projectId`), or for none (a member a new release ships), starts off in every other
   * project, left off by the system so a lead there may still staff it: one project's need never changes another's team.
   */
  keepToProject(agentId: string, projectId: string | null, actor: string): void {
    transaction(this.db, () => {
      const others = this.db.prepare('SELECT id FROM projects WHERE id IS NOT ?').all(projectId) as Array<{ id: string }>;
      for (const other of others) this.deactivateInProject(other.id, agentId, actor, { bySystem: true });
    });
  }

  private requireProject(projectId: string): { settings: string } {
    const row = this.db.prepare('SELECT settings FROM projects WHERE id = ?').get(projectId) as { settings: string } | undefined;
    if (!row) throw new DomainError('not_found', m.srv_work_project_not_found(), { projectId });
    return row;
  }

  /** Every name a member of the team has or was created with, from the table and the event log. */
  createdNames(): Set<string> {
    const names = new Set(this.list().map((a) => a.name));
    const rows = this.db.prepare("SELECT payload FROM events WHERE type = 'agent.created'").all() as Array<{ payload: string }>;
    for (const row of rows) {
      const p = JSON.parse(row.payload) as { agent?: { name?: string } };
      if (p.agent?.name) names.add(p.agent.name);
    }
    return names;
  }

  /**
   * Cortex as a work item's lead or reviewer (Agent Hub tasks it carries out itself). It is never
   * picked automatically; the item's run policy names its CLI and model.
   */
  cortex(): Agent {
    const row = this.db.prepare("SELECT * FROM agents WHERE system = 'cortex'").get() as AgentRow | undefined;
    if (row) return toAgent(row);
    const id = randomUUID();
    const timestamp = now();
    const taken = this.db.prepare("SELECT 1 FROM agents WHERE name = 'Cortex'").get();
    this.db.prepare(`
      INSERT INTO agents (id, name, role, persona, avatar_url, provider, preferred_model, fallback_models, active, system, created_at, updated_at)
      VALUES (?, ?, ?, '{}', NULL, 'claude-code', NULL, '[]', 1, 'cortex', ?, ?)
    `).run(id, taken ? 'Cortex (system)' : 'Cortex', 'Coordinator of the AI team', timestamp, timestamp);
    return this.get(id);
  }

  /** Remove from selection, preserving identities referenced by historical work and chats. */
  remove(id: string, actor: string): void {
    transaction(this.db, () => {
      const agent = this.get(id);
      if (agent.system) throw new DomainError('conflict', m.srv_chat_agent_delete_system());
      const row = this.db.prepare('SELECT deleted_at FROM agents WHERE id = ?').get(id) as { deleted_at: string | null };
      if (row.deleted_at) return;
      this.update(id, { active: false }, actor);
      this.db.prepare('UPDATE agents SET deleted_at = ? WHERE id = ?').run(now(), id);
      this.events.append({ projectId: null, type: 'agent.deleted', payload: { agentId: id, name: agent.name }, actor });
    });
  }

  update(id: string, patch: Partial<AgentInput>, actor: string): Agent {
    try {
      return transaction(this.db, () => {
        const row = this.db.prepare('SELECT deleted_at FROM agents WHERE id = ?').get(id) as { deleted_at: string | null } | undefined;
        if (row?.deleted_at) throw new DomainError('not_found', m.srv_chat_agent_not_found(), { agentId: id });
        const next = patched(this.get(id), patch);
        this.db.prepare(`
          UPDATE agents SET name = ?, role = ?, role_kinds = ?, persona = ?, avatar_url = ?, provider = ?, preferred_model = ?, model_selection = ?,
            fallback_models = ?, fallback_engines = ?, preferred_effort = ?, active = ?, updated_at = ? WHERE id = ?
        `).run(
          next.name.trim(),
          next.role.trim(),
          storedKinds(next.roleKinds),
          JSON.stringify(next.persona),
          next.avatarUrl ?? null,
          next.provider,
          next.preferredModel ?? null,
          next.modelSelection ?? null,
          JSON.stringify(next.fallbackModels ?? []),
          JSON.stringify(next.fallbackEngines ?? []),
          next.preferredEffort,
          next.active === false ? 0 : 1,
          now(),
          id,
        );
        const agent = this.get(id);
        if (!agent.active) {
          const projects = this.db.prepare("SELECT id FROM projects WHERE json_extract(settings, '$.projectLead.agentId') = ?").all(id) as Array<{ id: string }>;
          for (const project of projects) revokeProjectLead(this.db, this.events, project.id, id, actor);
        }
        this.events.append({ projectId: null, type: 'agent.updated', payload: { agentId: id, changes: patch }, actor });
        return agent;
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw new DomainError('conflict', m.srv_chat_agent_name_taken({ name: patch.name ?? '' }));
      throw error;
    }
  }
}

/**
 * An agent with a change applied, as `update` stores it. An effort level belongs to its CLI: a change
 * of CLI that names none drops it, the way the editor offers only the new CLI's levels.
 */
export function patched(current: Agent, patch: Partial<AgentInput>): Agent {
  const provider = patch.provider ?? current.provider;
  const effort = patch.preferredEffort !== undefined ? patch.preferredEffort : provider === current.provider ? current.preferredEffort : null;
  const modelSelection = patch.modelSelection !== undefined ? patch.modelSelection
    : patch.preferredModel !== undefined && patch.preferredModel !== current.preferredModel && current.modelSelection
      ? (patch.preferredModel ? 'manual' : 'auto') : current.modelSelection;
  return { ...current, ...patch, modelSelection, persona: patch.persona ?? current.persona, preferredEffort: effort ?? null };
}

/** The kinds of work an agent covers: its own when it has them (an empty list too), else the shipped role's (roleKinds.ts). */
export function agentRoleKinds(agent: Pick<Agent, 'role' | 'roleKinds'>): readonly RoleKind[] {
  return agent.roleKinds ?? SHIPPED_ROLE_KINDS.get(agent.role) ?? [];
}

/** Role kinds as the row keeps them: known kinds once each, in their order, or NULL for none of the agent's own. */
function storedKinds(kinds: readonly string[] | null | undefined): string | null {
  return kinds ? JSON.stringify(ROLE_KINDS.filter((kind) => kinds.includes(kind))) : null;
}

/** Cortex's face wherever agents show: the Orqestria mark the UI serves. */
const CORTEX_AVATAR = '/brand/orqestria-mark.png';

function toAgent(row: AgentRow): Agent {
  return {
    id: row.id,
    name: row.name,
    role: row.role,
    roleKinds: row.role_kinds === null ? null : JSON.parse(row.role_kinds) as RoleKind[],
    persona: JSON.parse(row.persona) as AgentPersona,
    avatarUrl: row.avatar_url ?? (row.system === 'cortex' ? CORTEX_AVATAR : null),
    provider: row.provider,
    preferredModel: row.preferred_model,
    modelSelection: row.model_selection ?? null,
    fallbackModels: JSON.parse(row.fallback_models) as string[],
    fallbackEngines: JSON.parse(row.fallback_engines) as Engine[],
    preferredEffort: row.preferred_effort ?? null,
    active: row.active === 1,
    system: row.system ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
