import { m, type Locale } from '@orqestria/i18n';
import { transaction, type Db } from './db.ts';
import type { ProjectRegistry } from './projects.ts';
import type { AgentRegistry } from './agents.ts';
import type { ErrorTrackingService } from './errorTracking.ts';
import { intakeFileIds, type IntakeCreate, type IntakeSession } from './projectIntake.ts';
import { intakePlanText } from './projectIntakePlanText.ts';

export function intakeStartup(d: { db: Db; errorTracking: Pick<ErrorTrackingService, 'configure'>; projects: ProjectRegistry; agents: Pick<AgentRegistry, 'list' | 'deactivateInProject'>;
  /** ChatService.startIntakeTask: the Hub plans the first version as it plans any request. */
  startTask: (projectId: string, input: { title: string; body: string; consult: string[]; start: boolean; locale: Locale; attachmentIds: string[] }, actor: string) => { conversationId: string } }) {
  /** Answers the Hub conversation the first version is planned in, or null when the person asked for no task. */
  return async (projectId: string, session: IntakeSession, input: IntakeCreate, actor: string): Promise<string | null> => {
    if (!session.plan) return null;
    const selectedLead = input.projectLead;
    const plan = { ...session.plan, operations: input.launch?.operations ?? session.plan.operations,
      leader: selectedLead ? (selectedLead.agentId ? { agentId: selectedLead.agentId, instructions: selectedLead.instructions, reason: session.plan.leader?.agentId === selectedLead.agentId ? session.plan.leader.reason : '' } : null) : session.plan.leader,
      team: input.agentIds ? session.plan.team.filter(member => input.agentIds!.includes(member.agentId)) : session.plan.team,
    };
    const locale = session.locale ?? 'en';
    const names = Object.fromEntries(d.agents.list().map(a => [a.id, a.name]));
    return transaction(d.db, () => {
      const saved = d.projects.get(projectId).settings.intakePlan as { sessionId?: string; conversationId?: string } | undefined;
      if (saved?.sessionId === session.id) return saved.conversationId ?? null;
      for (const id of session.excludedAgentIds ?? []) {
        if (d.agents.list().some(agent => agent.id === id)) d.agents.deactivateInProject(projectId, id, actor);
      }
      // Only the person's submitted local choice configures this new project; the model plan is preparation data.
      const operations = input.launch?.operations;
      if (operations?.target === 'local' && operations.debugging !== 'undecided') {
        d.errorTracking.configure(projectId, { enabled: operations.debugging !== 'off',
          ...(operations.debugging === 'off' ? {} : { mode: operations.debugging === 'fix' ? 'auto_fix' : 'auto_investigate' }),
          environments: ['local'] }, actor);
      }
      // The first version is planned like any request: the team the plan names gives its views, and the lead's
      // specification decides whether it is one task or a foundation per area with the parts that build on them.
      const conversationId = input.launch?.createTask ? d.startTask(projectId, { title: m.srv_intake_startup_title({}, { locale }),
        body: [m.srv_intake_startup_scope({}, { locale }), input.description ?? '', intakePlanText(plan, locale, names), m.srv_intake_operations_scope({}, { locale }), m.srv_intake_acceptance({}, { locale })].filter(Boolean).join('\n\n'),
        consult: plan.team.flatMap(member => names[member.agentId] ?? []), start: input.launch.startTask === true, locale, attachmentIds: intakeFileIds(session) }, actor).conversationId : null;
      d.projects.update(projectId, { settings: { ...d.projects.get(projectId).settings, intakePlan: { sessionId: session.id, plan, ...(conversationId ? { conversationId } : {}), launchRequested: input.launch?.startTask === true } } }, actor);
      return conversationId;
    });
  };
}
