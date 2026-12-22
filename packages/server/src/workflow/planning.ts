/** Validates the planning phase's JSON plan into a dependency DAG (ENGINEERING.md "Planning: valid DAG"). */
import { parseModelOutput } from './modelOutput.ts';
import { m } from '@orqestria/i18n';
import { z } from 'zod';
import { requestedSkillIdsSchema } from '../skillIds.ts';
import { roadmapClassificationSchema } from '../roadmap/classification.ts';
import type { BlockShape } from './blockRetry.ts';
import { extractJson } from './reviews.ts';
import { taskInterfaceContractSchema } from './taskContract.ts';

/** The plan as the retry names it (blockRetry.ts): a bare JSON object, or one in a json fence. */
export const PLAN_BLOCK: BlockShape = {
  fence: 'json',
  example: '{"items":[{"key":"health","title":"Add a health endpoint","type":"task","priority":"medium","description":"GET /health answers 200.","acceptance":["GET /health returns 200"],"dependsOn":[]}]}',
};

export const planSchema = z.object({
  items: z.array(z.object({
    key: z.string().trim().min(1).max(40),
    title: z.string().trim().min(1).max(300),
    type: z.enum(['task', 'subtask', 'bug', 'spike']).default('task'),
    workflow: z.string().trim().min(1).max(60).optional(),
    // Omission inherits the parent's validated mapping; another scope requires an explicit decision.
    roadmap: roadmapClassificationSchema.optional(),
    priority: z.enum(['low', 'medium', 'high', 'urgent']).default('medium'),
    description: z.string().max(4000).default(''),
    acceptance: z.array(z.string().max(1000)).max(20).default([]),
    dependsOn: z.array(z.string().max(40)).max(20).default([]),
    dependsOnWorkItemIds: z.array(z.uuid()).max(50).optional(),
    skillIds: requestedSkillIdsSchema.optional(),
    contract: taskInterfaceContractSchema.optional(),
  })).min(1).max(20),
  contracts: z.array(taskInterfaceContractSchema).max(50).optional(),
});

export type Plan = z.infer<typeof planSchema>;

export function parsePlan(answer: string | undefined): { plan: Plan; order: string[] } | { error: string } {
  const parsed = parseModelOutput(planSchema, extractJson(answer ?? ''));
  if (!parsed.success && parsed.error.issues.some(issue => issue.path[2] === 'skillIds')) return { error: m.srv_work_skill_ids_invalid() };
  if (!parsed.success) return { error: `plan is not valid JSON in the required format: ${parsed.error.issues[0]?.message ?? 'unknown'}` };
  const plan = parsed.data;
  const keys = new Set<string>();
  for (const item of plan.items) {
    if (keys.has(item.key)) return { error: `duplicate key ${item.key}` };
    keys.add(item.key);
  }
  for (const item of plan.items) {
    for (const dep of item.dependsOn) {
      if (!keys.has(dep)) return { error: `${item.key} depends on unknown key ${dep}` };
      if (dep === item.key) return { error: `${item.key} depends on itself` };
    }
    const deps = new Set<string>(item.dependsOn);
    const contract = item.contract ?? plan.contracts?.find((c) => c.contractId === item.key);
    if (contract) {
      for (const input of contract.inputs) {
        if (input.sourceTaskKey) {
          if (!keys.has(input.sourceTaskKey)) return { error: `${item.key} depends on unknown key ${input.sourceTaskKey}` };
          if (input.sourceTaskKey === item.key) return { error: `${item.key} depends on itself` };
          deps.add(input.sourceTaskKey);
        }
      }
    }
    // Scheduling consumes the returned plan, so contract inputs must persist as real
    // dependencies rather than only influencing the order in which cards are created.
    item.dependsOn = [...deps];
  }
  // Kahn's algorithm: a topological order exists exactly when there is no cycle.
  const indegree = new Map(plan.items.map((i) => [i.key, i.dependsOn.length]));
  const order: string[] = [];
  const queue = plan.items.filter((i) => i.dependsOn.length === 0).map((i) => i.key);
  while (queue.length) {
    const key = queue.shift()!;
    order.push(key);
    for (const item of plan.items) {
      if (item.dependsOn.includes(key)) {
        const next = (indegree.get(item.key) ?? 0) - 1;
        indegree.set(item.key, next);
        if (next === 0) queue.push(item.key);
      }
    }
  }
  if (order.length !== plan.items.length) return { error: 'dependencies form a cycle' };
  return { plan, order };
}
