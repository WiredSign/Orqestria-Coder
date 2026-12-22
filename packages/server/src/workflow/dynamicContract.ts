/** A task's immutable Dynamic policy. Children inherit the root's policy and authority. */
import type { DynamicSettings } from './dynamic.ts';
import type { TaskInterfaceContract } from './taskContract.ts';

export interface DynamicContract {
  settings: DynamicSettings;
  revision: number;
  rootItemId: string;
  maxExecutions: number;
  maxConsults: number;
  coordinatorAgentId: string | null;
  coordinatorRevision: number | null;
  plannedItemIds: string[];
  reserveLimit: number;
  frozenContracts?: Record<string, TaskInterfaceContract>;
  // Milestone M2: Milestone sub-orchestration scope & isolation
  subOrchestratorId?: string | null;
  milestoneKey?: string;
  milestoneBudget?: number;
}
