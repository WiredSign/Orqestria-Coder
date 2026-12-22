/** Serializable scheduling DTOs shared by the runtime and UI; no runtime imports. */
export interface ScheduleDefinition {
  title: string;
  description: string;
  taskType: 'task' | 'bug' | 'spike';
  priority: 'low' | 'medium' | 'high' | 'urgent';
  workflow: string;
  leadAgentId: string | null;
  reviewerAgentIds: string[];
  recurrenceAmount: number;
  recurrenceInterval: 'hours' | 'days' | 'weeks' | 'months';
  startsAt: string;
  deadlineAmount: number;
  deadlineUnit: 'hours' | 'days';
  active: boolean;
}
export interface ScheduledTask extends ScheduleDefinition {
  id: string;
  projectId: string;
  version: number;
  nextRunAt: string;
  lastGeneratedAt: string | null;
  lastError: string | null;
  generatedCount: number;
  archivedAt: string | null;
}
export interface ScheduledTaskRun {
  workItemId: string;
  scheduledAt: string;
  createdAt: string;
  dueAt: string;
  title: string;
  state: string;
}
