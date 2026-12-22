/**
 * The team's ready ideas (hubSuggestions.ts) in front of whoever coordinates a task: while it plans a task the
 * person gave it, it may take in the ones that complete that task. The ones it took are named in the specification
 * (`teamIdeaIds`) and count as used once the work is made, so they are not offered again as cards.
 */
import type { AgentRegistry } from './agents.ts';
import type { ChatTask } from './chatTasks.ts';
import type { Db } from './db.ts';
import { HubSuggestionStore } from './hubSuggestionStore.ts';
import { data } from './workflow/prompts.ts';

const IDEAS_OFFERED = 40;

/**
 * The block for the planning prompt; null when there is nothing to choose from. A task whose extent is fixed
 * elsewhere gets none: a project run's slice, quick work, and the app's own setup tasks.
 */
export function teamIdeasBlock(d: { db: Db; agents: Pick<AgentRegistry, 'listForProject'> }, task: ChatTask): string | null {
  const s = task.settings;
  if (s.projectRunId || s.quick || s.launchSetup || s.discovery || s.designDirections) return null;
  const team = new Map(d.agents.listForProject(task.projectId).map((agent) => [agent.id, agent]));
  const ideas = new HubSuggestionStore(d.db).teamReady(task.projectId, IDEAS_OFFERED).filter((idea) => team.has(idea.agentId));
  if (!ideas.length) return null;
  return [
    data('IDEAS OF THE TEAM', ideas.map((idea) => JSON.stringify({ id: idea.id, from: team.get(idea.agentId)!.name, kind: idea.kind, ...(idea.feature ? { extends: idea.feature } : {}), title: idea.title, why: idea.why })).join('\n')), // i18n-ignore: model input
    'The person lets you choose from these ideas for this task. Take one only when it completes what the person asked for here: the same feature for the same people, so the result would feel unfinished without it, and it is still missing from the project. Never take one that needs money, an outside service, personal data or another decision of the person, or one that makes the task clearly larger. Taking none is a normal answer.', // i18n-ignore: model input
    'For each idea you take, put its id in "teamIdeaIds" on the main task, add its observable result to acceptance, and say in the summary for the person what you added, whose idea it was and why. This is the one exception to keeping to what the person asked for. If others fit this task but are too large for it, name at most two of them in the summary as possible later work.', // i18n-ignore: model input
  ].join('\n');
}

/** The ideas the accepted specification took in are used; an id that is not a ready idea of the project is ignored. */
export function takeTeamIdeas(db: Db, projectId: string, ids: readonly string[] | undefined): void {
  const store = new HubSuggestionStore(db);
  for (const id of ids ?? []) store.use(projectId, id);
}
