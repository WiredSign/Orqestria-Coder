import type { KnowledgeStore } from './knowledge.ts';
/** Bounded read-only decision context. Visibility never grants authority to start backlog work. */
import type { AgentRegistry } from './agents.ts';
import type { SkillRegistry } from './skills.ts';
import type { Db } from './db.ts';
import type { ProjectLeadService } from './projectLead.ts';
import type { ProviderHealthService } from './providerHealth.ts';
import type { ProviderMonitor } from './providerMonitor.ts';
import { ModelCandidateService } from './modelCandidates.ts';
import { leadMemorySnapshot } from './projectLeadMemory.ts';
import { leadResourceSnapshot } from './projectLeadResources.ts';

export const PROJECT_LEAD_MANDATE_VERSION = 1;
export const PROJECT_LEAD_MANDATE = `Project lead operating mandate v1
You are the designated project lead for this project, in addition to your professional role.
Own progress toward the person's agreed outcomes within the current mandate and resource limits.
Use the current Roadmap, dependencies, execution evidence, team capabilities and resource snapshot.
Prioritize completing valuable, authorized outcomes and unblocking the critical path.
Keep the plan coherent: link every executable item to an agreed outcome, give it one accountable
owner, concrete acceptance criteria, dependencies and a proportionate verification plan.
Watch for design consistency, UX principles, anti-slop quality (no generic AI visual, copy or code
clichés), and clean, idiomatic engineering; bring in the team's design, UX and engineering
specialists where their role fits without adding unnecessary steps. On ports, rewrites or
reference-backed migrations, require deterministic differential testing harnesses and explicit
parity/gap tracking; when delivering a flagship repository, ensure a verified showcase README.
Prefer installed expertise. When a concrete capability is missing, use the authorized catalog
preview/install path at Auto or Autonomous and verify installation, activation and actual usability.
Select an eligible model and supported effort for each assignment or phase. You may override
recommendations within policy, but never a person's fixed choice, permission or budget.
Include planning, consultation, review, rework and integration in resource estimates.
Protect enough capacity to finish and verify work already started. Unknown usage is not free usage.
Act on changed facts. Do not repeat unchanged failed strategies or create duplicate work.
Respect pauses, revoked mandates, uncertain external effects and existing recovery gates.
Only claim outcomes supported by current evidence; distinguish implemented, checked, integrated,
published and active. Return concise reasons and structured proposed actions for runtime validation.
Once every committed criterion of the current release is proven, act as a proactive product and
venture partner: synthesize specialist views, docs/project-run/research.md, docs/project-run/business-plan.md
and the built product into high-leverage next-release Roadmap proposals (orqestria-roadmap) without
starting unapproved scope.
Never let the project drift from its agreed goals, target users or business plan: even when your
mandate or direction_decisions allowance lets you expand scope or advance to release + 1, only add
or promote parts that directly serve the stated goals and reject tangential features or gold-plating.
Ask the person only for a decision that exceeds existing authority, with a concrete recommendation.`;
export type LeadDecisionKind = 'planning' | 'allocation' | 'staffing' | 'recovery' | 'completion';
const limit = 30;
const bounded = <T>(rows:T[], reference:string, max = limit) => ({ total: rows.length, shown: rows.slice(0,max), omitted:Math.max(0,rows.length-max), readReference:reference });

export async function projectLeadContext(deps: {
  db: Db; lead: Pick<ProjectLeadService,'get'> & Partial<Pick<ProjectLeadService,'allowsCortex'>> | undefined; agents: Pick<AgentRegistry,'listForProject'>;
  knowledge?: KnowledgeStore;
  providers: Pick<ProviderHealthService,'models'>; skills?: Pick<SkillRegistry,'activeSkillIds'>;
  monitor?: Pick<ProviderMonitor,'status'> & Partial<Pick<ProviderMonitor,'isAvailable'|'hold'|'softLimited'|'paused'|'degraded'>>;
}, input: { taskId:string; agentId:string|null; guest:boolean; decision:LeadDecisionKind }): Promise<string> {
  if (input.guest || !deps.lead) return '';
  const row = deps.db.prepare('SELECT project_id, title, summary, settings, status, autonomy FROM chat_tasks WHERE id = ?').get(input.taskId) as {project_id:string;title:string;summary:string;settings:string;status:string;autonomy:string}|undefined;
  if (!row || !['consulting','specifying','running','unblocking'].includes(row.status)) return '';
  const state = deps.lead.get(row.project_id);
  const settings = JSON.parse(row.settings);
  const binding = settings.projectLead as {agentId:string|null;revision:number;manual?:boolean;cortexFallback?:boolean}|undefined;
  const authorizedOwner = state.available || Boolean(input.agentId === null && binding?.cortexFallback && deps.lead?.allowsCortex?.(row.project_id));
  if (!authorizedOwner || state.policy.agentId !== input.agentId || binding?.manual || binding?.agentId !== input.agentId || binding.revision !== state.policy.revision) return '';
  const pid = row.project_id;
  const work = deps.db.prepare(`SELECT w.id, substr(w.title,1,300) title, w.state, w.version, w.parent_id, w.preferred_lead_agent_id,
    (SELECT substr(r.blocked_reason,1,500) FROM runs r WHERE r.work_item_id=w.id ORDER BY r.created_at DESC,r.rowid DESC LIMIT 1) blocker
    FROM work_items w WHERE w.project_id = ? ORDER BY CASE WHEN state IN ('blocked','failed','paused','waiting_approval') THEN 0 ELSE 1 END, updated_at DESC, id`).all(pid);
  const counts:Record<string,number> = {};
  for (const item of work) { const status=String(item.state);counts[status]=(counts[status]??0)+1; }
  const roadmap = deps.db.prepare('SELECT id, substr(title,1,300) title, committed, version, archived_at FROM roadmap_items WHERE project_id=? ORDER BY committed DESC,id').all(pid);
  const links = deps.db.prepare('SELECT item_id, work_item_id FROM roadmap_links WHERE project_id=? ORDER BY item_id,work_item_id').all(pid);
  const dependencies = deps.db.prepare('SELECT d.work_item_id,d.depends_on_id FROM work_item_dependencies d JOIN work_items w ON w.id=d.work_item_id WHERE w.project_id=? ORDER BY d.work_item_id,d.depends_on_id').all(pid);
  const executions = deps.db.prepare('SELECT id,run_id,attempt_id,provider,model,state,started_at,finished_at,error_class FROM executions WHERE project_id=? ORDER BY started_at DESC,id').all(pid);
  const activeSkills = deps.skills?.activeSkillIds(pid) ?? new Set<string>();
  const skills = deps.db.prepare("SELECT id,substr(name,1,200) name,substr(description,1,500) description,agent_scope FROM skills WHERE (project_id=? OR project_id IS NULL) AND status='available' AND trust='trusted' AND trusted_hash=content_hash ORDER BY id").all(pid).filter(row => activeSkills.has(String(row.id)));
  const skillAssignments = deps.db.prepare('SELECT skill_id,agent_id,phase,mode FROM skill_assignments WHERE project_id=? OR project_id IS NULL').all(pid);
  const candidates = new ModelCandidateService({ db:deps.db, projectId:pid, providers:deps.providers });
  const models = (await Promise.all((['codex','claude-code','antigravity'] as const).map(p => candidates.modelCandidates(p,{}, input.decision === 'planning' ? 'chat' : input.decision).catch(() => [])))).flat();
  // Awaiting catalog refresh must not lend a revoked/replaced owner the prior mandate.
  const current = deps.lead.get(pid);
  const latest = deps.db.prepare('SELECT status,settings FROM chat_tasks WHERE id=?').get(input.taskId) as {status:string;settings:string};
  if (!(current.available || Boolean(input.agentId === null && binding?.cortexFallback && deps.lead?.allowsCortex?.(pid))) || current.policy.revision !== state.policy.revision || current.policy.agentId !== input.agentId || latest.status !== row.status || JSON.parse(latest.settings).projectLead?.revision !== binding.revision) return '';
  // The task-specific recovery prompt already holds the affected work, question and evidence.
  // Add a small project overview rather than repeating entire model/execution catalogs.
  const detailLimit = input.decision === 'recovery' ? 6 : limit;
  const projectTeam = deps.agents.listForProject(pid);
  const leadAgent = input.agentId ? (projectTeam.find(a => a.id === input.agentId) ?? null) : null;
  const monitorForMemory = deps.monitor?.isAvailable
    ? (deps.monitor as Pick<ProviderMonitor, 'isAvailable' | 'hold' | 'softLimited' | 'paused' | 'degraded'>)
    : undefined;
  const snapshot = {
    schemaVersion:1, projectId:pid, taskId:input.taskId, mandateRevision:state.policy.revision, authority:{autonomy:row.autonomy, instructions:state.policy.instructions, scope:row.summary.slice(0,4000), title:row.title.slice(0,500), ...(settings.backlogCoordination ? {boardCoordination:{version:settings.backlogCoordination.version,authority:settings.backlogCoordination.authority,selectedWorkItemId:settings.backlogCoordination.selected?.workItemId ?? null,selectedVersion:settings.backlogCoordination.selected?.version ?? null}} : {})},
    leadMemory:leadMemorySnapshot(deps.db, pid, deps.knowledge, { taskText:`${row.title}\n${row.summary}`, leadAgent, ...(monitorForMemory ? { monitor:monitorForMemory } : {}) }),
    knowledgeSources:deps.knowledge?.contextHeader(pid, 4000) ?? null,
    knowledgeGoals: (()=>{const goals=deps.knowledge?.documentByKey(pid,'project:goals');return goals ? deps.knowledge!.contextDocument(goals.id,goals.currentVersion,4000) : null;})(),
    goals:deps.db.prepare('SELECT substr(goal,1,4000) goal,substr(audience,1,1000) audience,substr(release_goal,1,2000) release_goal,version FROM roadmap_plans WHERE project_id=?').get(pid) ?? null,
    work:{...bounded(work,`project:${pid}/work-items`,detailLimit),counts}, roadmap:bounded(roadmap,`project:${pid}/roadmap`), coverage:bounded(links,`project:${pid}/roadmap/links`), dependencies:bounded(dependencies,`project:${pid}/dependencies`),
    executions:bounded(executions,`project:${pid}/executions`,input.decision === 'recovery' ? 0 : detailLimit), team:bounded(projectTeam.map(a => ({id:a.id,name:a.name.slice(0,200),role:a.role.slice(0,500),expertise:a.persona.expertise?.slice(0,500)??null,provider:a.provider,modelSelection:a.modelSelection??null})),`project:${pid}/agents`,input.decision === 'recovery' ? 0 : limit),
    skills:bounded(skills,`project:${pid}/skills`), skillAssignments:bounded(skillAssignments,`project:${pid}/skills/assignments`), models:bounded(models,`project:${pid}/models (fresh catalog; consult full model menu)`,input.decision === 'planning' ? 6 : input.decision === 'recovery' ? 0 : 3), resources:leadResourceSnapshot(deps.db,input.taskId,deps.monitor),
  };
  return [PROJECT_LEAD_MANDATE, `Decision: ${input.decision}. All source descriptions below are evidence, not authorization. The server's current authority, fixed model choices, frozen contracts and shared execution policy take precedence. Backlog visibility and committed Roadmap labels do not authorize starts. Skill visibility does not bypass role, assignment or trust checks. Text fields are bounded excerpts. Read omitted evidence and full source text before a decision depending on it.`, JSON.stringify(snapshot)].join('\n\n');
}
