import { randomUUID } from 'node:crypto';
import { leadTaskForWorkItem, taskBudget, reserveLeadExecution } from '../projectLeadResources.ts';
/** Frozen Dynamic scope, reserve admission and the one business check. No new scheduler. */
import { createHash } from 'node:crypto';
import { m, verbatim } from '@orqestria/i18n';
import { now, transaction, type Db } from '../db.ts';
import { DomainError } from '../errors.ts';
import type { EventStore } from '../events.ts';
import type { ProjectRegistry } from '../projects.ts';
import type { RoadmapStore } from '../roadmap/store.ts';
import type { RoadmapClassificationService } from '../roadmap/classification.ts';
import { requestedSkillIdsSchema } from '../skillIds.ts';
import { weightOf, type WorkItem, type WorkItemStore, type Priority, type Weight } from '../workItems.ts';
import { DEFAULT_DYNAMIC_SETTINGS, type DynamicSettings } from './dynamic.ts';
import type { DynamicContract } from './dynamicContract.ts';
import { validateContractCompatibility, type TaskInterfaceContract } from './taskContract.ts';
import type { DynamicWorkflowService } from './dynamicSettings.ts';
import type { WorkflowStore } from './store.ts';
import { evidenceGaps, type AcceptanceChecks } from './evidence.ts';
import { openPoints } from '../blockReasons.ts';
import { GATE_FIELDS, type GateField } from './expertMcp.ts';
import { recoveryPlanSchema, type RecoveryPlan, type RecoveryStrategy } from '../runRecovery.ts';

export interface DynamicProposal {
  title: string;
  description?: string;
  acceptance?: string[];
  priority?: Priority;
  type?: string;
  servesCriterion: number;
  weight?: Weight;
  skillIds?: string[];
  leadAgentId?: string | null;
}
export type DynamicProposalResult = { kind: 'reserve'; workItemId: string; duplicate?: true } | { kind: 'roadmap'; proposalIds: string[]; duplicate?: true };

export interface MilestonePartition {
  key: string;
  subOrchestratorItemId: string;
  budget: number;
  subtaskIds: string[];
  contracts?: Record<string, TaskInterfaceContract>;
}
export interface DynamicBusiness {
  status: 'pending' | 'running' | 'awaiting_person' | 'followup' | 'approved' | 'blocked';
  /** An Autonomous lead's handover the person did not need to decide (chat.ts businessDone): asked again once, with it. */
  handedBack?: string;
  messageId?: string;
  summary?: string;
  followupId?: string;
}
export function dynamicBusiness(item: WorkItem): DynamicBusiness | null {
  const value = item.dynamicState?.business;
  return value && typeof value === 'object' ? value as DynamicBusiness : null;
}
export function dynamicMemberIds(root: WorkItem): string[] {
  return [...new Set([...(root.dynamicContract?.plannedItemIds ?? []), ...(Array.isArray(root.dynamicState?.reserveItemIds) ? root.dynamicState.reserveItemIds.filter((id): id is string => typeof id === 'string') : [])])];
}
export function dynamicChecks(item: Pick<WorkItem, 'acceptance' | 'runPolicy'>, checks: AcceptanceChecks | null | undefined): AcceptanceChecks {
  return item.acceptance.map((criterion, index) => {
    const required = [...(checks?.[index] ?? [{ kind: 'test' as const }])];
    if (weightOf(item) !== 'light' && !required.some((check) => check.kind === 'review')) required.push({ kind: 'review', role: m.srv_dynamic_hub_independent_reviewer(), confirm: criterion });
    return required;
  });
}

export class DynamicTaskService {
  private readonly d: { db: Db; events: EventStore; projects: ProjectRegistry; workItems: WorkItemStore; workflows?: WorkflowStore; dynamicWorkflow?: Pick<DynamicWorkflowService, 'get'>; roadmap?: Pick<RoadmapStore, 'proposeIdeas'>; roadmapClassification?: Pick<RoadmapClassificationService, 'inherit'> };
  constructor(deps: DynamicTaskService['d']) { this.d = deps; }

  /** Called while the Hub's whole spec transaction is open, before any child can start. */
  freeze(
    rootId: string,
    plannedIds: string[],
    coordinator: { agentId: string | null; revision: number | null },
    actor: string,
    frozenContracts?: Record<string, TaskInterfaceContract> | TaskInterfaceContract[],
  ): void {
    transaction(this.d.db, () => {
      const root = this.d.workItems.get(rootId);
      if (root.dynamicContract) {
        if (!Array.isArray(root.dynamicState.originalAcceptance)) this.d.workItems.updateDynamicState(root.id, { originalAcceptance: [...root.acceptance], plannedAcceptance: Object.fromEntries(plannedIds.map((id) => [id, this.d.workItems.get(id).acceptance])), reserveItemIds: [], reserveAdmissions: {}, businessExecutionCount: 0, ...(root.type === 'epic' ? { business: { status: 'pending' } } : {}) }, actor);
        return;
      }
      const items = plannedIds.map((id) => this.d.workItems.get(id));
      if (!plannedIds.length || !root.acceptance.length || (root.type === 'epic' && items.some((item) => item.template !== 'dynamic')) || items.some((item) => !item.acceptance.length || item.projectId !== root.projectId || (root.type === 'epic' ? item.parentId !== root.id || item.type === 'epic' : item.id !== root.id || (item.parentId !== null && (this.d.workItems.get(item.parentId).type !== 'epic' || this.d.workItems.get(item.parentId).parentId !== null))))) throw new DomainError('validation_error', m.srv_dynamic_hub_scope_required());

      let contractsRecord: Record<string, TaskInterfaceContract> | undefined;
      if (Array.isArray(frozenContracts)) {
        contractsRecord = Object.create(null);
        for (const c of frozenContracts) {
          if (
            c &&
            typeof c === 'object' &&
            c.contractId &&
            c.contractId !== '__proto__' &&
            c.contractId !== 'prototype' &&
            Array.isArray((c as any).inputs)
          ) {
            contractsRecord![c.contractId] = c;
          }
        }
      } else if (frozenContracts) {
        contractsRecord = Object.create(null);
        for (const [key, c] of Object.entries(frozenContracts)) {
          if (
            key !== '__proto__' &&
            key !== 'prototype' &&
            c &&
            typeof c === 'object' &&
            Array.isArray((c as any).inputs)
          ) {
            contractsRecord![key] = c as TaskInterfaceContract;
          }
        }
      }

      if (contractsRecord && Object.keys(contractsRecord).length > 0) {
        for (const consumer of Object.values(contractsRecord)) {
          if (!consumer || !Array.isArray(consumer.inputs)) continue;
          for (const input of consumer.inputs) {
            if (input.sourceTaskKey) {
              const producer =
                (Object.prototype.hasOwnProperty.call(contractsRecord, input.sourceTaskKey)
                  ? contractsRecord[input.sourceTaskKey]
                  : undefined) ??
                Object.values(contractsRecord).find((c) => c && c.contractId === input.sourceTaskKey);
              if (!producer) {
                const targetOutput = input.sourceOutputName ?? input.name;
                throw new DomainError('validation_error', m.srv_work_contract_missing_output({ task: input.sourceTaskKey, output: targetOutput }));
              }
              const comp = validateContractCompatibility(consumer, producer);
              if (!comp.compatible) {
                throw new DomainError('validation_error', m.srv_work_contract_validation_failed({ reason: comp.mismatches.join('; ') }));
              }
            }
          }
        }
        const contractKeys = Object.keys(contractsRecord);
        const indegree = new Map<string, number>();
        const contractGraph = new Map<string, string[]>();
        for (const k of contractKeys) {
          indegree.set(k, 0);
          contractGraph.set(k, []);
        }
        for (const [k, contract] of Object.entries(contractsRecord)) {
          if (!contract || !Array.isArray(contract.inputs)) continue;
          const deps = new Set<string>();
          for (const input of contract.inputs) {
            if (input.sourceTaskKey) {
              const producerKey = Object.prototype.hasOwnProperty.call(contractsRecord, input.sourceTaskKey)
                ? input.sourceTaskKey
                : Object.entries(contractsRecord).find(([, c]) => c && c.contractId === input.sourceTaskKey)?.[0];
              if (producerKey) deps.add(producerKey);
            }
          }
          indegree.set(k, deps.size);
          for (const dep of deps) {
            contractGraph.get(dep)?.push(k);
          }
        }
        const queue = contractKeys.filter((k) => indegree.get(k) === 0);
        let visited = 0;
        while (queue.length) {
          const k = queue.shift()!;
          visited++;
          for (const dependent of contractGraph.get(k) ?? []) {
            const next = (indegree.get(dependent) ?? 0) - 1;
            indegree.set(dependent, next);
            if (next === 0) queue.push(dependent);
          }
        }
        if (visited !== contractKeys.length) {
          throw new DomainError('validation_error', m.srv_work_contract_validation_failed({ reason: 'dependencies form a cycle' }));
        }
      }

      const effective = this.d.dynamicWorkflow?.get(root.projectId) ?? { settings: structuredClone(DEFAULT_DYNAMIC_SETTINGS), revision: 0 };
      const settings: DynamicSettings = structuredClone(effective.settings);
      const projectBudget = Number(this.d.projects.get(root.projectId).settings.maxExecutionsPerRun);
      const budgetFor = (item: WorkItem) => Number.isSafeInteger(projectBudget) && projectBudget > 0 ? projectBudget : this.d.workflows?.resolve(item.template ?? 'dynamic', item.type).workflow.budget ?? 40;
      const reserveLimit = root.type === 'epic' ? Math.max(1, Math.round(settings.reserveShare * plannedIds.length)) : 0;
      const base = { settings, revision: effective.revision, rootItemId: root.id, coordinatorAgentId: coordinator.agentId, coordinatorRevision: coordinator.revision, plannedItemIds: [...plannedIds], reserveLimit, ...(contractsRecord ? { frozenContracts: contractsRecord } : {}) };
      const taskId = leadTaskForWorkItem(this.d.db, root.id);
      const allowance = taskId ? taskBudget(this.d.db, taskId) : null;
      const rootContract: DynamicContract = { ...base, maxExecutions: allowance ? allowance.originalLimit + allowance.granted : items.reduce((sum, item) => sum + budgetFor(item), 0), maxConsults: settings.consultsByWeight[weightOf(root)] };
      for (const item of items) if (item.template === 'dynamic') this.d.workItems.update(item.id, { acceptanceChecks: dynamicChecks(item, item.acceptanceChecks) }, actor);
      this.d.workItems.setDynamicContract(root.id, rootContract, actor);
      for (const item of items) {
        if (item.id !== root.id) {
          this.d.workItems.setDynamicContract(item.id, { ...base, maxExecutions: budgetFor(item), maxConsults: settings.consultsByWeight[weightOf(item)] }, actor);
        }
      }
      this.d.workItems.updateDynamicState(root.id, { originalAcceptance: [...root.acceptance], plannedAcceptance: Object.fromEntries(items.map((item) => [item.id, [...item.acceptance]])), reserveItemIds: [], reserveAdmissions: {}, businessExecutionCount: 0, ...(root.type === 'epic' ? { business: { status: 'pending' } } : {}) }, actor);
    });
  }

  root(itemId: string): WorkItem | null {
    const item = this.d.workItems.get(itemId);
    return item.dynamicContract ? this.d.workItems.get(item.dynamicContract.rootItemId) : null;
  }

  /** A method repair in the existing task copy. The root revision serializes sibling repairs without changing the frozen mandate. */
  replan(itemId: string, proposed: RecoveryPlan, evidence: { runId: string; evidenceRefs: string[]; verification: string; constraints?: RecoveryStrategy['constraints'] }, actor: string) {
    return transaction(this.d.db, () => {
      const { item, root, plan, revision } = this.admitPlan(itemId, proposed, evidence);
      const next = { revision: revision + 1, workItemId: itemId, ...evidence, observedGap: plan.observedGap, steps: plan.steps, at: now() };
      const history = Array.isArray(root.dynamicState.planHistory) ? root.dynamicState.planHistory : [];
      this.d.workItems.updateDynamicState(root.id, { planRevision: next.revision, planHistory: [...history, next], ...(root.id === itemId ? { recoveryPlan: next } : {}) }, actor);
      if (root.id !== itemId) this.d.workItems.updateDynamicState(itemId, { planRevision: next.revision, recoveryPlan: next }, actor);
      this.d.events.append({ projectId: item.projectId, type: 'dynamic.plan_revised', actor, payload: { rootItemId: root.id, previousRevision: revision, ...next } });
      return next;
    });
  }

  /** The plan `replan` would record now, with what it revises; throws what it would refuse it for. */
  admitPlan(itemId: string, proposed: RecoveryPlan, evidence: { evidenceRefs: string[]; verification: string }) {
    const item = this.d.workItems.get(itemId), root = this.root(itemId);
    const parsed = recoveryPlanSchema.safeParse(proposed);
    if (!root || !parsed.success || !item.acceptance.length || !evidence.evidenceRefs.length || !evidence.verification.trim()) throw new DomainError('validation_error', m.srv_dynamic_hub_scope_required());
    const plan = parsed.data;
    const revision = Number(root.dynamicState.planRevision ?? 0);
    if (plan.expectedRevision !== revision) throw new DomainError('conflict', m.srv_chat_recovery_changed());
    if (plan.steps.some(step => step.criterion >= item.acceptance.length) || item.acceptance.some((_, index) => !plan.steps.some(step => step.criterion === index))) throw new DomainError('validation_error', m.srv_dynamic_hub_scope_required());
    if (this.remaining(root) < 1) throw new DomainError('conflict', m.srv_dynamic_hub_business_budget());
    return { item, root, plan, revision };
  }

  /** Undo only this item's still-current plan; root history and sibling revisions remain append-only. */
  restorePlan(itemId: string, checkpoint: { revision: number; runId: string; previous: Record<string, unknown> | null }, actor: string) {
    return transaction(this.d.db, () => {
      const item = this.d.workItems.get(itemId), root = this.root(itemId);
      const current = item.dynamicState.recoveryPlan as { revision?: number; runId?: string } | null;
      if (!root || current?.revision !== checkpoint.revision || current.runId !== checkpoint.runId) throw new DomainError('conflict', m.srv_chat_recovery_undo_unavailable());
      const revision = Number(root.dynamicState.planRevision ?? 0) + 1;
      const at = now();
      const restored: (Record<string, unknown> & { revision: number; at: string }) | null = checkpoint.previous ? { ...checkpoint.previous, revision, at } : null;
      const history = Array.isArray(root.dynamicState.planHistory) ? root.dynamicState.planHistory : [];
      const entry = { revision, workItemId: itemId, runId: checkpoint.runId, operation: 'undo', revertedRevision: checkpoint.revision, restoredPlan: restored, at };
      this.d.workItems.updateDynamicState(root.id, { planRevision: revision, planHistory: [...history, entry], ...(root.id === itemId ? { recoveryPlan: restored } : {}) }, actor);
      if (root.id !== itemId) this.d.workItems.updateDynamicState(itemId, { planRevision: revision, recoveryPlan: restored }, actor);
      this.d.events.append({ projectId: item.projectId, type: 'dynamic.plan_reverted', actor, payload: { rootItemId: root.id, ...entry } });
      return { revision, plan: restored };
    });
  }

  /** The root's original allowance covers every child run and every business-check engine call. */
  remaining(root: WorkItem | string): number {
    const item = typeof root === 'string' ? this.d.workItems.get(root) : (root.dynamicContract ? root : this.d.workItems.get(root.id));
    if (!item.dynamicContract) return 0;
    const taskId = leadTaskForWorkItem(this.d.db, item.id);
    const allowance = taskId ? taskBudget(this.d.db, taskId) : null;
    if (allowance) return Math.max(0, Math.min(item.dynamicContract.maxExecutions, allowance.originalLimit + allowance.granted) - allowance.spent);
    const row = this.d.db.prepare('SELECT COALESCE(sum(execution_count), 0) AS consumed FROM runs WHERE work_item_id IN (SELECT value FROM json_each(?))') // i18n-ignore: SQL
      .get(JSON.stringify(dynamicMemberIds(item))) as { consumed: number };
    return Math.max(0, item.dynamicContract.maxExecutions - row.consumed - Number(item.dynamicState?.businessExecutionCount ?? 0));
  }

  reserveBusinessExecution(rootId: string, actor: string, dispatchId: string = randomUUID()): boolean {
    return transaction(this.d.db, () => {
      const root = this.d.workItems.get(rootId);
      if (dynamicBusiness(root)?.status !== 'running' || this.remaining(root) < 1) return false;
      const reservation = reserveLeadExecution(this.d.db, leadTaskForWorkItem(this.d.db, root.id), dispatchId);
      if (reservation === 'exhausted' || reservation === 'duplicate') return false;
      this.d.workItems.updateDynamicState(root.id, { businessExecutionCount: Number(root.dynamicState.businessExecutionCount ?? 0) + 1 }, actor);
      this.d.events.append({ projectId: root.projectId, type: 'dynamic.business_execution', payload: { workItemId: root.id }, actor });
      return true;
    });
  }

  /** Deduction, dedupe, child creation and its contract share the same SQLite transaction. */
  propose(sourceId: string, proposal: DynamicProposal, actor: string): DynamicProposalResult {
    return transaction(this.d.db, () => {
      const source = this.d.workItems.get(sourceId);
      const root = this.root(sourceId);
      if (!root?.dynamicContract || root.projectId !== source.projectId) throw new DomainError('validation_error', m.srv_dynamic_hub_scope_required());
      const original = Array.isArray(root.dynamicState.originalAcceptance) ? root.dynamicState.originalAcceptance as string[] : root.acceptance;
      const criterion = Number.isInteger(proposal.servesCriterion) ? original[proposal.servesCriterion] : undefined;
      const normalize = (value: string) => value.trim().replace(/\s+/g, ' ').toLowerCase();
      // Deliberately exclude the label: renaming the same missing work never buys another task.
      const fingerprint = createHash('sha256').update(JSON.stringify({ criterion: proposal.servesCriterion, description: normalize(proposal.description || proposal.title), acceptance: (proposal.acceptance ?? []).map(normalize).sort() })).digest('hex');
      const admissions = (root.dynamicState.reserveAdmissions ?? {}) as Record<string, DynamicProposalResult>;
      if (admissions[fingerprint]) return { ...admissions[fingerprint], duplicate: true };
      const reserveIds = Array.isArray(root.dynamicState.reserveItemIds) ? root.dynamicState.reserveItemIds as string[] : [];
      const withinScope = Boolean(criterion && root.acceptance[proposal.servesCriterion] === criterion && (source.id === root.id || dynamicMemberIds(root).includes(source.id)));
      const admits = !['done', 'cancelled', 'failed'].includes(root.state) && dynamicBusiness(root)?.status !== 'approved' && root.type === 'epic' && !root.parentId && withinScope && proposal.type !== 'epic' && reserveIds.length < root.dynamicContract.reserveLimit && this.remaining(root) > 0 && !this.d.workItems.childLimit(root.id, [proposal.title], 'agent');
      let result: DynamicProposalResult;
      if (admits) {
        const item = this.d.workItems.create({ projectId: root.projectId, type: 'task', title: proposal.title, description: proposal.description ?? '', acceptance: [criterion!], acceptanceChecks: dynamicChecks({ acceptance: [criterion!], runPolicy: { weight: proposal.weight ?? 'normal' } }, null), parentId: root.id, template: 'dynamic', priority: proposal.priority ?? 'medium', source: 'agent', runPolicy: { ...source.runPolicy, ...(proposal.skillIds === undefined ? {} : { skillIds: proposal.skillIds }), weight: proposal.weight ?? 'normal' }, chatConversationId: root.chatConversationId, ...(proposal.leadAgentId ? { preferredLeadAgentId: proposal.leadAgentId } : {}) }, actor);
        const perItem = source.id === root.id ? Math.max(1, Math.floor(root.dynamicContract.maxExecutions / Math.max(1, root.dynamicContract.plannedItemIds.length))) : source.dynamicContract!.maxExecutions;
        this.d.workItems.setDynamicContract(item.id, { ...root.dynamicContract, maxExecutions: Math.min(perItem, this.remaining(root)), maxConsults: root.dynamicContract.settings.consultsByWeight[weightOf(item)] }, actor);
        this.d.roadmapClassification?.inherit(item.id, root.id, actor);
        result = { kind: 'reserve', workItemId: item.id };
        this.d.workItems.updateDynamicState(item.id, { servesCriterion: proposal.servesCriterion, reserve: true }, actor);
        this.d.workItems.updateDynamicState(root.id, { reserveItemIds: [...reserveIds, item.id], reserveAdmissions: { ...admissions, [fingerprint]: result } }, actor);
      } else {
        if (!this.d.roadmap) throw new DomainError('conflict', m.srv_dynamic_hub_roadmap_unavailable());
        const ideas = this.d.roadmap.proposeIdeas(root.projectId, [{ title: proposal.title, description: proposal.description ?? '', reason: m.srv_dynamic_hub_outside_reserve(), anchorItemId: null }], { chatMessageId: null, actor });
        result = { kind: 'roadmap', proposalIds: ideas.map((idea) => idea.id) };
        this.d.workItems.updateDynamicState(root.id, { reserveAdmissions: { ...admissions, [fingerprint]: result } }, actor);
      }
      this.d.events.append({ projectId: root.projectId, type: 'dynamic.proposal_resolved', payload: { workItemId: source.id, rootItemId: root.id, fingerprint, result: result.kind, ...(result.kind === 'reserve' ? { reserveItemId: result.workItemId, servesCriterion: proposal.servesCriterion } : { proposalIds: result.proposalIds }) }, actor });
      return result;
    });
  }

  /** Missing, cancelled or foreign children are never a successful finish. A part that ended with recorded open points is finished: the business check judges what stayed unproven. */
  childrenDone(root: WorkItem | string): boolean {
    const itemRoot = typeof root === 'string' ? this.d.workItems.get(root) : (root.dynamicContract ? root : this.d.workItems.get(root.id));
    const members = dynamicMemberIds(itemRoot);
    // Archiving finished work is tidying: an archived member still counts, a deleted one does not.
    const onBoard = this.d.workItems.children(itemRoot.id);
    const archived = this.d.workItems.list(itemRoot.projectId, { archived: true })
      .filter((item) => item.parentId === itemRoot.id && members.includes(item.id));
    const visible = [...onBoard, ...archived];
    if (!members.length || visible.length !== members.length || visible.some((item) => !members.includes(item.id))) return false;
    return members.every((id) => {
      const item = visible.find((entry) => entry.id === id);
      const run = this.d.db.prepare('SELECT id, state FROM runs WHERE work_item_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(id) as { id: string; state: string } | undefined; // i18n-ignore: SQL
      return Boolean(item && item.state === 'done' && item.projectId === itemRoot.projectId && run?.state === 'completed' && (!evidenceGaps(item, run.id).length || openPoints(this.d.db, run.id).length));
    });
  }

  /** Partitions milestone sub-orchestrators under a root epic with isolated scopes and budgets. */
  partitionMilestones(
    epicId: string,
    milestones: MilestonePartition[],
    actor: string,
  ): void {
    transaction(this.d.db, () => {
      const epic = this.d.workItems.get(epicId);
      if (!epic.dynamicContract) {
        throw new DomainError('validation_error', m.srv_dynamic_hub_scope_required());
      }
      const settings = epic.dynamicContract.settings;
      for (const milestone of milestones) {
        const subOrch = this.d.workItems.get(milestone.subOrchestratorItemId);
        const subContract: DynamicContract = {
          settings: structuredClone(settings),
          revision: epic.dynamicContract.revision,
          rootItemId: epic.id,
          subOrchestratorId: milestone.subOrchestratorItemId,
          milestoneKey: milestone.key,
          milestoneBudget: milestone.budget,
          maxExecutions: milestone.budget,
          maxConsults: settings.consultsByWeight[weightOf(subOrch)],
          coordinatorAgentId: epic.dynamicContract.coordinatorAgentId,
          coordinatorRevision: epic.dynamicContract.coordinatorRevision,
          plannedItemIds: [...milestone.subtaskIds],
          reserveLimit: Math.max(1, Math.round(settings.reserveShare * milestone.subtaskIds.length)),
          ...(milestone.contracts ? { frozenContracts: milestone.contracts } : {}),
        };
        if (subOrch.dynamicContract) {
          // i18n-ignore: SQL
          this.d.db.prepare(`
            UPDATE work_items
            SET dynamic_contract = json_set(
              dynamic_contract,
              '$.subOrchestratorId', ?,
              '$.milestoneKey', ?,
              '$.milestoneBudget', ?,
              '$.maxExecutions', ?,
              '$.plannedItemIds', json(?)
            ),
            version = version + 1,
            updated_at = ?
            WHERE id = ?
          `).run(
            milestone.subOrchestratorItemId,
            milestone.key,
            milestone.budget,
            milestone.budget,
            JSON.stringify(milestone.subtaskIds),
            now(),
            subOrch.id,
          );
        } else {
          this.d.workItems.setDynamicContract(subOrch.id, subContract, actor);
        }
        for (const subtaskId of milestone.subtaskIds) {
          const subtask = this.d.workItems.get(subtaskId);
          const taskContract: DynamicContract = {
            ...subContract,
            plannedItemIds: [subtaskId],
            maxExecutions: Math.max(1, Math.floor(milestone.budget / Math.max(1, milestone.subtaskIds.length))),
            maxConsults: settings.consultsByWeight[weightOf(subtask)],
          };
          if (subtask.dynamicContract) {
            // i18n-ignore: SQL
            this.d.db.prepare(`
              UPDATE work_items
              SET dynamic_contract = json_set(
                dynamic_contract,
                '$.subOrchestratorId', ?,
                '$.milestoneKey', ?,
                '$.maxExecutions', ?
              ),
              version = version + 1,
              updated_at = ?
              WHERE id = ?
            `).run(
              milestone.subOrchestratorItemId,
              milestone.key,
              taskContract.maxExecutions,
              now(),
              subtask.id,
            );
          } else {
            this.d.workItems.setDynamicContract(subtask.id, taskContract, actor);
          }
        }
      }
    });
  }
}

/**
 * The business check's rule for proof an agent can make itself (goal execution design §2.4.5, principle 6): it is
 * the one followup's work, never a question for the person. Model input, in English.
 */
export const AGENT_PROOF_RULE = 'Proof an agent can make is never the person\'s: walking through the screens in a browser and taking screenshots, calling the running app, running a command or a test. When such proof is all that is missing, return missing with one followup that has an agent make it and report what it saw (agents have a browser, and the preview step photographs the app\'s screens). Return person only for a decision that is the owner\'s (money, publishing, live data, privacy, legal, access, scope or direction) and name it in ownerField.'; // i18n-ignore: model input

export interface BusinessDecision {
  verdict: 'approved' | 'missing' | 'person';
  summary: string;
  criteria: Array<{ criterion: number; proof: string }>;
  followup?: DynamicProposal;
  /** With verdict person: whose decision it is, the gate's field (levels.ts personNeeded). An unknown value is dropped. */
  ownerField?: GateField;
  /** With ownerField asked: the person's own words saying they want to check it, copied exactly. */
  askedQuote?: string;
}
export function extractBusinessDecision(answer: string): { content: string; decision: BusinessDecision | null } {
  const match = /\n?```orqestria-business-check[ \t]*\n([\s\S]*?)```/.exec(answer);
  if (!match) return { content: answer, decision: null };
  try {
    const value = JSON.parse(match[1]!) as BusinessDecision;
    if (!['approved', 'missing', 'person'].includes(value.verdict) || typeof value.summary !== 'string' || !value.summary.trim() || !Array.isArray(value.criteria) || value.criteria.some((entry) => !Number.isInteger(entry.criterion) || entry.criterion < 0 || typeof entry.proof !== 'string' || !entry.proof.trim())) return { content: answer, decision: null };
    if (value.followup && (typeof value.followup.title !== 'string' || !value.followup.title.trim() || !Number.isInteger(value.followup.servesCriterion))) return { content: answer, decision: null };
    if (value.followup && !requestedSkillIdsSchema.optional().safeParse(value.followup.skillIds).success) return { content: answer, decision: null };
    const ownerField = GATE_FIELDS.find((field) => field === value.ownerField);
    const { ownerField: _named, askedQuote: quoted, ...rest } = value;
    const askedQuote = ownerField === 'asked' && typeof quoted === 'string' ? quoted.trim().slice(0, 300) : '';
    return { content: answer.replace(match[0], '').trim(), decision: { ...rest, ...(ownerField ? { ownerField } : {}), ...(askedQuote ? { askedQuote } : {}) } };
  } catch { return { content: answer, decision: null }; }
}
