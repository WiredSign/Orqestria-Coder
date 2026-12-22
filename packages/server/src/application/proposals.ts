/** Structured proposals share the existing Hub cards and owner approval, never a model's identity or project. */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { m } from '@orqestria/i18n';
import { patched, type Agent, type AgentRegistry, type AgentModelSelection } from '../agents.ts';
import { checkAgentEffort } from '../agentEffort.ts';
import type { ChatService, AgentProposal } from '../chat.ts';
import type { Db } from '../db.ts';
import { DomainError } from '../errors.ts';
import type { McpService } from '../mcp.ts';
import type { ProviderHealthService } from '../providerHealth.ts';
import type { SkillRegistry } from '../skills.ts';
import { ROLE_KINDS } from '../workflow/templates.ts';
import { applicationOperation, type ApplicationOperation } from './agentMcp.ts';

const text = z.string().trim().min(1);
const persona = z.object({ liveVoice: z.enum(['juniper', 'cove']).optional(), expertise: z.string().max(2000).optional(), toneOfVoice: z.string().max(2000).optional(), thinkingDna: z.string().max(4000).optional(), primaryObjective: z.string().max(2000).optional(), successCriteria: z.string().max(2000).optional(), mustDo: z.string().max(4000).optional(), mustNotDo: z.string().max(4000).optional() }).strict();
export const proposalAgentSchema = z.object({ name: text.max(80), role: text.max(120), roleKinds: z.array(z.enum(ROLE_KINDS)).max(ROLE_KINDS.length), provider: z.enum(['codex', 'claude-code', 'antigravity']), preferredModel: text.max(120).nullable(), preferredEffort: text.max(20).nullable(), persona }).strict();
const skills = z.array(z.object({ skillId: text.max(200), mode: z.enum(['mandatory', 'dynamic']) }).strict()).max(20).refine(rows => new Set(rows.map(r => r.skillId)).size === rows.length);
const mcp = z.array(z.object({ serverName: text.max(200), instruction: text.max(2000) }).strict()).max(10).refine(rows => new Set(rows.map(r => r.serverName)).size === rows.length);
export const projectAgentProposalSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('create'), agent: proposalAgentSchema, skills, mcp }).strict(),
  z.object({ operation: z.literal('update'), agentId: text.max(200), patch: proposalAgentSchema.partial(), skills: skills.optional(), mcp: mcp.optional() }).strict(),
]);
export type ProjectAgentProposalInput = z.infer<typeof projectAgentProposalSchema>;
export interface AgentProposalSelection { agent: z.infer<typeof proposalAgentSchema>; skills: z.infer<typeof skills>; mcp: z.infer<typeof mcp> }
export interface AgentProposalUpdate { agentId: string; expectedHash: string; modelSelection?: { before: AgentModelSelection | null; after: AgentModelSelection | null }; before: AgentProposalSelection; after: AgentProposalSelection; patch: Partial<AgentProposalSelection['agent']>; skills?: AgentProposalSelection['skills']; mcp?: AgentProposalSelection['mcp'] }
export interface ProposalDeps { db: Db; agents: AgentRegistry; skills: SkillRegistry; mcp?: McpService; providers: ProviderHealthService }
export const proposalConflict = () => new DomainError('version_conflict', m.srv_application_proposal_changed());
/** Bind approval to the displayed card and its owner; terminal markers do not invalidate a successful replay. */
export function agentProposalApprovalHash(projectId: string, messageId: string, proposal: AgentProposal): string {
  const { approvalHash: _hash, agentId: _result, dismissed: _dismissed, ...reviewed } = proposal;
  return createHash('sha256').update(JSON.stringify({ projectId, messageId, reviewed })).digest('hex');
}
export function assertAgentProposalApproval(projectId: string, messageId: string, proposal: AgentProposal, approvalHash: string | undefined): void {
  if (!proposal.structured || !approvalHash || proposal.approvalHash !== approvalHash || agentProposalApprovalHash(projectId, messageId, proposal) !== approvalHash) throw proposalConflict();
}
export const selectionAgentInput = (selection: AgentProposalSelection) => ({ ...selection.agent, modelSelection: selection.agent.preferredModel ? 'manual' as const : null });

export function proposalAgentFields(agent: Agent): AgentProposalSelection['agent'] {
  return { name: agent.name, role: agent.role, roleKinds: agent.roleKinds ?? [], provider: agent.provider, preferredModel: agent.preferredModel, preferredEffort: agent.preferredEffort, persona: agent.persona };
}

/** A selection has no permission to lift an explicit deny, including a project/global or phase-specific one. */
function proposalSkillDenials(d: ProposalDeps, projectId: string, agentId?: string) {
  return d.skills.assignments().filter(rule => rule.mode === 'disabled'
    && (rule.agentId === null || rule.agentId === agentId) && (rule.projectId === null || rule.projectId === projectId));
}

export function validateProposalSkills(d: ProposalDeps, projectId: string, selected: AgentProposalSelection['skills'], agentId?: string, selectionChanged = true): void {
  const denied = new Set(proposalSkillDenials(d, projectId, agentId).map(rule => rule.skillId));
  for (const choice of selected) {
    const skill = d.skills.get(choice.skillId);
    if (!skill.usable || (skill.projectId && skill.projectId !== projectId) || (selectionChanged && denied.has(choice.skillId))) throw new DomainError('validation_error', m.srv_application_proposal_skill_invalid());
  }
}

/** Identity and assignments are checked together: changing either invalidates the stored owner card. */
export function projectAgentState(d: ProposalDeps, projectId: string, agentId: string): { selection: AgentProposalSelection; hash: string; agent: Agent } {
  const agent = d.agents.get(agentId);
  const rules = d.skills.assignments({ agentId });
  const servers = d.mcp?.assignments(projectId).filter(row => row.agentId === agentId) ?? [];
  const selection: AgentProposalSelection = {
    agent: proposalAgentFields(agent),
    skills: rules.filter(rule => !rule.phase && (!rule.projectId || rule.projectId === projectId) && rule.mode !== 'disabled').map(rule => ({ skillId: rule.skillId, mode: rule.mode as 'mandatory' | 'dynamic' })),
    mcp: servers.filter(row => row.provider === agent.provider).map(row => ({ serverName: row.serverName, instruction: row.instruction })),
  };
  return { agent, selection, hash: createHash('sha256').update(JSON.stringify({ projectId, agent, rules, denials: proposalSkillDenials(d, projectId, agentId), servers })).digest('hex') };
}

/** Durable creation provenance is necessary; being currently off elsewhere alone never establishes ownership. */
export function assertExclusiveProjectAgent(d: ProposalDeps, projectId: string, agentId: string): void {
  const agent = d.agents.get(agentId);
  if (!agent.active || agent.system || !d.agents.listForProject(projectId).some(a => a.id === agentId)) throw new DomainError('forbidden', m.srv_application_agent_not_exclusive());
  const created = d.db.prepare("SELECT project_id FROM events WHERE type = 'chat.agent_proposal_created' AND json_extract(payload, '$.agentId') = ?").all(agentId) as Array<{ project_id: string }>;
  if (created.length !== 1 || created[0]!.project_id !== projectId) throw new DomainError('forbidden', m.srv_application_agent_not_exclusive());
  const projects = d.db.prepare('SELECT id FROM projects WHERE id <> ?').all(projectId) as Array<{ id: string }>;
  if (projects.some(p => !d.agents.inactiveInProject(p.id).has(agentId))) throw new DomainError('forbidden', m.srv_application_agent_not_exclusive());
  // Structured historical references, including activation then deactivation, must not be erased by current off flags.
  const history = d.db.prepare(`SELECT 1 FROM events e, json_tree(e.payload) j WHERE e.project_id IS NOT NULL AND e.project_id <> ? AND j.type = 'text' AND j.value = ?
    AND NOT (e.type = 'agent.project_deactivated' AND COALESCE(json_extract(e.payload, '$.bySystem'), 0) = 1) LIMIT 1`).get(projectId, agentId);
  const used = d.db.prepare(`SELECT 1 FROM executions WHERE project_id <> ? AND agent_id = ?
    UNION ALL SELECT 1 FROM chat_conversations WHERE project_id <> ? AND agent_id = ?
    UNION ALL SELECT 1 FROM chat_messages m JOIN chat_conversations c ON c.id=m.conversation_id WHERE c.project_id <> ? AND m.agent_id = ?
    UNION ALL SELECT 1 FROM chat_tasks WHERE project_id <> ? AND speaker_agent_id = ?
    UNION ALL SELECT 1 FROM mcp_assignments WHERE project_id <> ? AND agent_id = ?
    UNION ALL SELECT 1 FROM skill_assignments WHERE project_id <> ? AND agent_id = ? LIMIT 1`).get(...Array.from({ length: 6 }, () => [projectId, agentId]).flat());
  if (history || used) throw new DomainError('forbidden', m.srv_application_agent_not_exclusive());
}

/** Reuse the owner's live model/effort and native assignment rules; no provider probe is a model-selected operation. */
export async function validateProposalSelection(d: ProposalDeps, projectId: string, selection: AgentProposalSelection, agentId?: string, skillsChanged = true): Promise<void> {
  const parsed = z.object({ agent: proposalAgentSchema, skills, mcp }).strict().safeParse(selection);
  if (!parsed.success) throw new DomainError('validation_error', m.srv_core_invalid_json());
  const agent = selectionAgentInput(selection);
  if (agent.modelSelection === 'manual') {
    const health = (await d.providers.get()).find(p => p.provider === agent.provider);
    if (!health?.installed || health.auth.state !== 'logged_in') throw new DomainError('validation_error', m.srv_model_policy_catalog_unavailable({ provider: agent.provider }));
  }
  await checkAgentEffort(agent, provider => d.providers.models(provider));
  validateProposalSkills(d, projectId, selection.skills, agentId, skillsChanged);
  for (const server of selection.mcp) {
    if (!d.mcp) throw new DomainError('validation_error', m.srv_chat_mcp_unavailable());
    d.mcp.assertAssignable(projectId, agent.provider, server.serverName);
  }
}

export async function prepareProjectAgentProposal(d: ProposalDeps, projectId: string, input: ProjectAgentProposalInput): Promise<AgentProposal> {
  let update: AgentProposalUpdate | undefined;
  let selection: AgentProposalSelection;
  if (input.operation === 'update') {
    assertExclusiveProjectAgent(d, projectId, input.agentId);
    const before = projectAgentState(d, projectId, input.agentId);
    const desired = patched(before.agent, input.patch);
    selection = { agent: proposalAgentFields(desired), skills: input.skills ?? before.selection.skills, mcp: input.mcp ?? before.selection.mcp };
    if ((input.mcp || input.patch.provider) && d.mcp?.assignments(projectId).some(server => server.agentId === input.agentId && server.provider !== before.agent.provider)) throw proposalConflict();
    // Provider changes must explicitly describe their MCP choices; old-provider assignments cannot be silently discarded.
    if (input.patch.provider && input.patch.provider !== before.agent.provider && input.mcp === undefined && before.selection.mcp.length) throw proposalConflict();
    const modelChanged = input.patch.provider !== undefined || input.patch.preferredModel !== undefined || input.patch.preferredEffort !== undefined;
    update = { agentId: input.agentId, expectedHash: before.hash, ...(modelChanged ? { modelSelection: { before: before.agent.modelSelection ?? null, after: desired.modelSelection ?? null } } : {}), before: before.selection, after: selection, patch: input.patch, ...(input.skills ? { skills: input.skills } : {}), ...(input.mcp ? { mcp: input.mcp } : {}) };
  } else selection = { agent: input.agent, skills: input.skills, mcp: input.mcp };
  // Omitted skills preserve existing rules, including allowed rules masked by explicit denies.
  await validateProposalSelection(d, projectId, selection, update?.agentId, input.operation === 'create' || input.skills !== undefined);
  if (update) { assertExclusiveProjectAgent(d, projectId, update.agentId); if (projectAgentState(d, projectId, update.agentId).hash !== update.expectedHash) throw proposalConflict(); }
  return { kind: 'agent', ...selection.agent, gender: null, skills: selection.skills.map(s => ({ ...s, name: d.skills.get(s.skillId).name })), mcp: selection.mcp.map(s => ({ server: s.serverName, instruction: s.instruction })), structured: selection, ...(update ? { update } : {}), agentId: null, dismissed: false };
}

export function proposalApplicationOperations(chat: () => ChatService): ApplicationOperation[] {
  return [applicationOperation({ name: 'propose_project_agent', description: 'Propose a validated project agent creation or exact update on the current Hub reply. Only a primary reply to the latest verified human message may propose. Owner approval is required; updates require durable exclusive project ownership.', schema: projectAgentProposalSchema, readOnly: false, available: c => c.binding.kind === 'chat' && chat().canProposeOwnerChange(c.binding.messageId),
    execute: async (input, context) => { const proposal = await chat().proposeProjectAgent(context.authority.owner.type === 'chat_reply' ? context.authority.owner.messageId : '', input, context.assertCurrent); return { outcome: 'proposed', proposal }; } }),
  applicationOperation({ name: 'propose_error_ticket_status', description: 'Propose an open/resolved/ignored native ticket status on the current primary human Hub reply. No ticket changes until the owner approves the displayed exact change.', schema: z.object({ ticketId: text.max(200), status: z.enum(['open', 'resolved', 'ignored']), reason: text.max(4000) }).strict(), readOnly: false, available: c => c.binding.kind === 'chat' && chat().canProposeOwnerChange(c.binding.messageId),
    execute: (input, context) => { context.assertCurrent(); const proposal = chat().proposeErrorTicketStatus(context.authority.owner.type === 'chat_reply' ? context.authority.owner.messageId : '', input); return { outcome: 'proposed', proposal }; } })];
}
