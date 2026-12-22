import { m } from '@orqestria/i18n';
import { z } from 'zod';
import { DomainError } from '../errors.ts';
import { WORK_ITEM_TYPES, type WorkItemStore } from '../workItems.ts';
import type { StepSettings, Workflow } from '../workflow/steps.ts';
import type { WorkflowStore } from '../workflow/store.ts';
import { applicationOperation } from './agentMcp.ts';
import { redactData } from './diagnostics.ts';
import { listPage, listPageSchema } from './paging.ts';

const workflowKey = z.string().min(1).max(60);
const schema = z.discriminatedUnion('section', [
  listPageSchema.extend({ section: z.literal('list') }),
  listPageSchema.extend({ section: z.literal('detail'), workflowKey }),
  listPageSchema.extend({ section: z.literal('assignments'), workflowKey: workflowKey.optional() }),
]);

function summary(workflow: Workflow) {
  return { key: workflow.key, name: workflow.name, description: workflow.description, builtIn: workflow.builtIn,
    defaultFor: workflow.defaultFor, version: workflow.version, budget: workflow.budget ?? null, stepCount: workflow.steps.length };
}

function stepView(step: StepSettings, automatic: boolean) {
  const { type, lead, reviewerIds, reviewerCount, reviewerModes, level, model, instructions, tdd, skillIds,
    reads, gate, revisionRounds, boardState, goal, deliverable, rubric, tests, review, update } = step;
  return { type, automatic, lead, reviewerIds, reviewerCount, reviewerModes, level, model, instructions, tdd, skillIds,
    reads, gate, revisionRounds, boardState, goal, deliverable, rubric,
    tests: tests && { scope: tests.scope, onFail: tests.onFail, fixAttempts: tests.fixAttempts },
    review: review && { handOn: review.handOn, flagOutdated: review.flagOutdated, onContradiction: review.onContradiction },
    update: update && { rewrite: update.rewrite, revalidate: update.revalidate, propose: update.propose },
  };
}

export function workflowApplicationOperation(workflows: WorkflowStore, workItems: WorkItemStore, privateRoot: string) {
  return applicationOperation({
    name: 'read_project_workflows',
    description: 'Read active workflow definitions, their ordered steps, or effective board assignments for visible project work. Follow nextOffset with snapshotHash. Workflow settings proposals use the existing proposal path.',
    schema, readOnly: true, readOnlyEffect: true, // The stored catalog only.
    execute(input, ctx) {
      const { projectId, owner } = ctx.authority;
      const { section } = input;
      const active = workflows.list(); // The current catalog is shared and every active definition is assignable.
      if (section === 'list') {
        const { section: _, ...page } = input;
        const defaults = Object.fromEntries(WORK_ITEM_TYPES.map(type => [type, workflows.defaultKeyFor(type)]));
        return { definitionScope: 'shared', defaults, ...listPage(active.map(w => redactData(summary(w), privateRoot)), page, { projectId, section }) };
      }
      const { workflowKey, offset, limit, snapshotHash } = input;
      const page = { offset, limit, snapshotHash };
      const scope = { projectId, owner, section, workflowKey };
      const workflow = workflowKey === undefined ? undefined : active.find(w => w.key === workflowKey);
      if (workflowKey !== undefined && !workflow) throw new DomainError('not_found', m.srv_workflow_not_found());
      if (section === 'detail' && workflow) {
        const steps = [...workflow.steps.map(step => stepView(step, false)),
          ...Object.values(workflow.automatic ?? {}).map(step => stepView(step, true))];
        return { workflow: redactData(summary(workflow), privateRoot),
          steps: listPage(steps.map(step => redactData(step, privateRoot)), page, { ...scope, version: workflow.version }) };
      }
      const visible = ctx.visibleWorkItemIds();
      const resolvedWorkflows = new Map<string, ReturnType<WorkflowStore['resolve']>>();
      const rows = workItems.list(projectId).filter(work => visible.has(work.id)).map(work => {
        const key = JSON.stringify([work.template, work.type]);
        const resolved = resolvedWorkflows.get(key) ?? workflows.resolve(work.template, work.type);
        resolvedWorkflows.set(key, resolved);
        return { workItemId: work.id, type: work.type, workflowKey: resolved.workflow.key, workflowVersion: resolved.workflow.version,
          fellBack: resolved.fellBack, approvalPhases: work.approvalPhases };
      }).filter(row => workflowKey === undefined || row.workflowKey === workflowKey);
      return listPage(rows, page, scope);
    },
  });
}
