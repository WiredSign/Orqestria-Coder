/**
 * The name a person reads for a workflow. A custom workflow, or a built-in one that was renamed, is
 * shown as stored: a name is content, like a title. A built-in one still under the name it was
 * seeded with (packages/server/src/workflow/steps.ts BUILT_IN_NAMES, stored in English) is shown in
 * the language of the page.
 */
import { m } from '@orqestria/i18n';
import type { ServerWorkflow } from './client/api';

/** The built-in workflows, by key: the name they are seeded with, and that name in the page's language. */
const BUILT_IN = new Map<string, { seeded: string; name: () => string }>([
  ['dynamic', { seeded: 'Dynamic', name: () => m.dynamic_name() }], // i18n-ignore: seeded workflow name
  ['task', { seeded: 'Full workflow', name: () => m.workflow_builtin_task() }], // i18n-ignore: the seeded name is compared, never shown
  ['small', { seeded: 'Small task', name: () => m.workflow_builtin_small() }], // i18n-ignore
  ['bug', { seeded: 'Bug fix', name: () => m.workflow_builtin_bug() }], // i18n-ignore
  ['spike', { seeded: 'Spike', name: () => m.workflow_builtin_spike() }], // i18n-ignore
  ['epic', { seeded: 'Epic planning', name: () => m.workflow_builtin_epic() }], // i18n-ignore
]);

export function workflowName(workflow: Pick<ServerWorkflow, 'key' | 'name' | 'builtIn'>): string {
  const builtIn = workflow.builtIn ? BUILT_IN.get(workflow.key) : undefined;
  return builtIn && workflow.name === builtIn.seeded ? builtIn.name() : workflow.name;
}

/**
 * The name of the workflow with this key. A key missing from the list (the list did not load, or
 * the workflow is gone) reads as a built-in's name where it is one, else as the key itself.
 */
export function workflowNameByKey(workflows: ServerWorkflow[] | undefined, key: string): string {
  const workflow = workflows?.find((w) => w.key === key);
  if (workflow) return workflowName(workflow);
  return BUILT_IN.get(key)?.name() ?? key;
}
