/** One revisioned settings store shared by the workflow editor and scoped Agent Hub tools. */
import { m } from '@orqestria/i18n';
import { now, transaction, type Db } from '../db.ts';
import { DomainError } from '../errors.ts';
import type { EventStore } from '../events.ts';
import type { ProjectRegistry } from '../projects.ts';
import { DEFAULT_DYNAMIC_SETTINGS, DYNAMIC_BOUNDS, dynamicResetSchema, dynamicUpdateSchema, validateDynamicSettings, type DynamicSettings, type DynamicSettingsPatch } from './dynamic.ts';

export interface DynamicWorkflowState {
  settings: DynamicSettings; revision: number; bounds: typeof DYNAMIC_BOUNDS;
  activeContracts: Array<{ rootItemId: string; revision: number; maxExecutions: number; maxConsults: number }>;
}
export interface DynamicWorkflowUpdate { expectedRevision: number; patch: DynamicSettingsPatch; reason: string }
export type DynamicWorkflowResult = DynamicWorkflowState & { effectiveFor: 'future_tasks' };
export class DynamicWorkflowService {
  private readonly d: { db: Db; events: EventStore; projects: ProjectRegistry };
  constructor(deps: DynamicWorkflowService['d']) { this.d = deps; }
  get(projectId: string): DynamicWorkflowState {
    const raw = this.d.projects.get(projectId).settings.dynamicWorkflow;
    let revision = 0;
    let settings = structuredClone(DEFAULT_DYNAMIC_SETTINGS);
    if (raw !== undefined) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(key => !['revision', 'settings'].includes(key))) throw new DomainError('validation_error', m.srv_dynamic_invalid_settings());
      const stored = raw as { revision?: unknown; settings?: unknown };
      if (!Number.isSafeInteger(stored.revision) || (stored.revision as number) < 1) throw new DomainError('validation_error', m.srv_dynamic_invalid_settings());
      revision = stored.revision as number;
      settings = validateDynamicSettings(stored.settings);
    }
    const roots = new Map<string, DynamicWorkflowState['activeContracts'][number]>();
    const rows = this.d.db.prepare("SELECT DISTINCT root.dynamic_contract FROM work_items member JOIN work_items root ON root.id=json_extract(member.dynamic_contract,'$.rootItemId') AND root.project_id=member.project_id WHERE member.project_id=? AND root.dynamic_contract IS NOT NULL AND member.state NOT IN ('done','cancelled') AND member.archived_at IS NULL AND member.deleted_at IS NULL").all(projectId) as Array<{dynamic_contract:string}>;
    for (const row of rows) {
      const contract = JSON.parse(row.dynamic_contract) as DynamicWorkflowState['activeContracts'][number];
      roots.set(contract.rootItemId, { rootItemId: contract.rootItemId, revision: contract.revision, maxExecutions: contract.maxExecutions, maxConsults: contract.maxConsults });
    }
    return { settings, revision, bounds: structuredClone(DYNAMIC_BOUNDS), activeContracts: [...roots.values()] };
  }
  /** What update would write, checked as update checks it, without writing: the current state and the settings after. */
  preview(projectId: string, input: DynamicWorkflowUpdate): { current: DynamicWorkflowState; settings: DynamicSettings } {
    const parsed = dynamicUpdateSchema.safeParse(input);
    if (!parsed.success) throw new DomainError('validation_error', m.srv_dynamic_invalid_settings());
    const current = this.get(projectId);
    if (this.d.projects.get(projectId).status !== 'active') throw new DomainError('forbidden', m.srv_dynamic_project_inactive());
    if (parsed.data.expectedRevision !== current.revision) throw new DomainError('version_conflict', m.srv_dynamic_revision_conflict(), { expectedRevision: parsed.data.expectedRevision, revision: current.revision });
    const patch = parsed.data.patch;
    return { current, settings: validateDynamicSettings({ ...current.settings, ...patch, consultsByWeight: { ...current.settings.consultsByWeight, ...patch.consultsByWeight } }) };
  }
  update(projectId: string, input: DynamicWorkflowUpdate, actor: string): DynamicWorkflowResult {
    return transaction(this.d.db, () => {
      const { current, settings } = this.preview(projectId, input);
      if (JSON.stringify(settings) === JSON.stringify(current.settings)) return { ...current, effectiveFor: 'future_tasks' };
      const revision = current.revision + 1;
      const project = this.d.projects.get(projectId);
      this.d.db.prepare('UPDATE projects SET settings=?,updated_at=? WHERE id=?').run(JSON.stringify({ ...project.settings, dynamicWorkflow: { settings, revision } }), now(), projectId);
      this.d.events.append({ projectId, type: 'project.dynamic_workflow_changed', actor, payload: { before: current.settings, after: settings, previousRevision: current.revision, revision, reason: input.reason.trim(), effectiveFor: 'future_tasks' } });
      return { ...this.get(projectId), effectiveFor: 'future_tasks' };
    });
  }
  reset(projectId: string, input: { expectedRevision: number; reason: string }, actor: string): DynamicWorkflowResult {
    const parsed = dynamicResetSchema.safeParse(input);
    if (!parsed.success) throw new DomainError('validation_error', m.srv_dynamic_invalid_settings());
    return this.update(projectId, { ...parsed.data, patch: structuredClone(DEFAULT_DYNAMIC_SETTINGS) }, actor);
  }
}
