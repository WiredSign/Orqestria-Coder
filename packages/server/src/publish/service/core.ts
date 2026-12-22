/**
 * What the parts of PublishService share (service.ts is the facade; drafts.ts and analysis.ts are
 * its parts): the stores and engines it was built with, the sign-in the page started last per CLI,
 * the fixed facts about the hosts that have no adapter yet, and the few helpers every part needs.
 */
import { randomBytes } from 'node:crypto';
import { m } from '@orqestria/i18n';
import { transaction, type Db } from '../../db.ts';
import { DomainError } from '../../errors.ts';
import type { EventStore } from '../../events.ts';
import type { KeyedMutex } from '../../locks.ts';
import type { ProjectRegistry } from '../../projects.ts';
import type { SecretStore } from '../../secrets.ts';
import type { AdapterRegistry, Capabilities } from '../adapters/contract.ts';
import type { AgentPassDeps } from '../analysis/agent.ts';
import type { EnvName, ProjectAnalysis } from '../analysis/types.ts';
import type { PublishEngine } from '../engine.ts';
import type { LoginSessions } from '../login.ts';
import type { RunLogs } from '../logs.ts';
import type { PublishStore } from '../store.ts';
import type { PublishTools, ToolId } from '../tools.ts';
import type { PublishMcp } from './mcpGuard.ts';
import { ACTIVE_RUN_STATES, type DeploymentTarget, type Json, type PlanKind, type ProviderKind } from '../types.ts';

export interface PublishCore {
  db: Db;
  events: EventStore;
  store: PublishStore;
  engine: PublishEngine;
  secrets: SecretStore;
  projects: ProjectRegistry;
  locks: KeyedMutex;
  tools: PublishTools;
  logins: LoginSessions;
  adapters: AdapterRegistry;
  logs: RunLogs;
  /** What the agent passes (the analysis, the failure explanation) run with. */
  agent: AgentPassDeps;
  /** `<home>/agent-work`: where the analysis exports are made, which an agent pass reads. Beside `<home>/publish`, which agent runs may not read (D28). */
  exportRoot: string;
  /** The sign-in the page started last, per CLI: a CLI has one private folder, so one sign-in at a time. */
  lastLogin: Map<ToolId, string>;
  /** The MCP servers and their tool policies: confirming the Vercel account limits the Vercel MCP server's tools for agents (D2, D28). Absent: nothing is limited. */
  mcp: PublishMcp | undefined;
  now: () => Date;
}

/** The actor of what Publish does on its own. */
export const PUBLISH_ACTOR = 'publish';

/** The plan kinds whose runs are the target's publish runs: a domain run (`dns`) holds the target, but is not one (Ruling 13). */
export const PUBLISH_RUN_KINDS: readonly PlanKind[] = ['publish', 'rollback'];

/** The hosts that are reached through a CLI the page installs and signs in to. */
export const TOOL_OF: Partial<Record<ProviderKind, ToolId>> = { vercel: 'vercel' };

/**
 * What the hosts without an adapter in this release can do, so the wizard names the real reason a
 * project does not fit them before "not yet available" (design §8.3–§8.5): App Platform runs servers,
 * workers, cron and web sockets but wipes its disk on every release; an own server with Docker runs
 * anything; file hosting serves files.
 */
export const FIXED_CAPABILITIES: Partial<Record<ProviderKind, Capabilities>> = {
  do_app: {
    runtimes: ['static', 'node', 'php', 'python', 'other'], features: { serverProcess: true, persistentDisk: false, workers: false, cron: false, websockets: true },
    rollback: 'code', environments: ['test', 'live'], dns: false, purchase: false,
  },
  ssh_docker: {
    runtimes: ['static', 'node', 'php', 'python', 'other'], features: { serverProcess: true, persistentDisk: true, workers: true, cron: true, websockets: true },
    rollback: 'code', environments: ['test', 'live'], dns: true, purchase: false,
  },
  sftp: { runtimes: ['static'], features: {}, rollback: 'files_limited', environments: ['test', 'live'], dns: false, purchase: false },
};

export function notFound(details?: Record<string, unknown>): DomainError {
  return new DomainError('not_found', m.srv_publish_not_found(), details);
}

export const isObject = (value: unknown): value is Record<string, Json> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The target's analysis, once it is done; null while it runs, after it failed, or when there is none. */
export function analysisOf(core: PublishCore, target: DeploymentTarget): ProjectAnalysis | null {
  const record = target.analysisId === null ? null : core.store.analysis(target.analysisId);
  return record?.state === 'done' && record.result !== null ? (record.result as unknown as ProjectAnalysis) : null;
}

/** The env names the person or Orqestria gives a value for, and whether the target has one: names only, never a value. */
export function valueList(target: DeploymentTarget, analysis: ProjectAnalysis | null): Array<{ name: string; set: boolean }> {
  const asked = (analysis?.envNames ?? []).filter((env: EnvName) => env.class === 'person' || env.class === 'generated').map((env) => env.name);
  const names = [...new Set([...asked, ...Object.keys(target.secretRefs)])];
  return names.map((name) => ({ name, set: Object.hasOwn(target.secretRefs, name) }));
}

/** `publish.target_changed`, for the project stream (D27): what changed, never a value. */
export function targetChanged(core: PublishCore, target: Pick<DeploymentTarget, 'id' | 'projectId'>, payload: Record<string, Json>, actor: string): void {
  core.events.append({ projectId: target.projectId, type: 'publish.target_changed', payload: { targetId: target.id, ...payload }, actor });
}

/** A value Orqestria makes for the app (D35), in the format the framework expects. */
function generatedValue(format: EnvName['format']): string {
  const bytes = randomBytes(32);
  if (format === 'laravel_app_key') return `base64:${bytes.toString('base64')}`;
  if (format === 'base64_32') return bytes.toString('base64');
  return bytes.toString('hex');
}

/**
 * The generated values (D35) of `analysis` the target has not got yet, made now with
 * `crypto.randomBytes` and kept in SecretStore for this environment. Never returned, never logged:
 * the event names them only.
 */
export function ensureGenerated(core: PublishCore, target: DeploymentTarget, analysis: ProjectAnalysis | null, actor: string): DeploymentTarget {
  return transaction(core.db, () => {
    // The values as they are now: one set meanwhile (another request, a plan) is kept, never written over.
    const current = core.store.target(target.id) ?? target;
    const missing = (analysis?.envNames ?? []).filter((envName) => envName.class === 'generated' && !Object.hasOwn(current.secretRefs, envName.name));
    if (missing.length === 0) return current;
    const refs = { ...current.secretRefs };
    for (const envName of missing) refs[envName.name] = core.secrets.put(generatedValue(envName.format));
    const updated = core.store.updateTarget(target.id, { secretRefs: refs });
    targetChanged(core, target, { change: 'values', names: missing.map((envName) => envName.name) }, actor);
    return updated;
  });
}

/**
 * Refuses (`conflict`, `run_active`) while a run that is still active publishes with `tool`: a new
 * sign-in rewrites the CLI's private folder, and the run's next call would act as somebody else.
 */
export function assertNoRunUses(core: PublishCore, tool: ToolId): void {
  const busy = core.store.runsIn(ACTIVE_RUN_STATES).some((run) => {
    const target = core.store.target(run.targetId);
    return target !== null && TOOL_OF[target.provider] === tool;
  });
  if (busy) throw new DomainError('conflict', m.srv_publish_run_active(), { reason: 'run_active' });
}
